import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Blobs, createPlatform, migrate, type Sql } from "@agent-sites/core";
import { fileBlobs } from "./blobs/files.ts";
import { createHttpServer } from "./http.ts";
import { createOutbound } from "./outbound.ts";
import type { Settings } from "./settings.ts";
import { openSqlite } from "./sqlite.ts";

const TICK_MS = 60_000;
/** The other half of a request may never come, and Docker kills a container ten seconds after asking it to stop. */
const PATIENCE_MS = 3_000;

export interface RunningServer {
  port: number;
  /** Stop accepting, let running requests, the tick and deferred work finish, close the database. */
  close(): Promise<void>;
}

export async function startServer(settings: Settings): Promise<RunningServer> {
  mkdirSync(settings.dataDir, { recursive: true });
  const db = await openDatabase(settings);
  await migrateAll(db);

  const deferred = new Set<Promise<unknown>>();
  const platform = createPlatform(
    {
      control: db,
      siteData: () => db,
      blobs: await openBlobs(settings),
      outbound: createOutbound(),
      now: () => new Date(),
      defer(work) {
        const tracked = work
          .catch((error) => console.error("Background work failed:", error))
          .finally(() => deferred.delete(tracked));
        deferred.add(tracked);
      },
    },
    settings.config,
    settings.people,
  );

  // The next tick is set only when this one is done, so they never overlap.
  let timer: NodeJS.Timeout;
  let ticking = Promise.resolve();
  let closing = false;
  const scheduleTick = (delay: number) => {
    timer = setTimeout(() => {
      ticking = platform
        .tick()
        .catch((error) => console.error("Scheduled refresh failed:", error))
        .then(() => {
          if (!closing) scheduleTick(TICK_MS);
        });
    }, delay);
  };

  const server = createHttpServer(platform.fetch, {
    scheme: new URL(settings.config.appOrigin).protocol as "http:" | "https:",
    trustProxy: settings.trustProxy,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, resolve);
  });
  scheduleTick(1_000);

  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      closing = true;
      clearTimeout(timer);
      // Otherwise a connection that has just been answered stays open for minutes, and so do we.
      server.keepAliveTimeout = 1;
      const late = setTimeout(() => server.closeAllConnections(), PATIENCE_MS);
      await new Promise((resolve) => server.close(resolve));
      clearTimeout(late);
      await Promise.all([ticking, settings.people.recorded()]);
      await Promise.all(deferred);
      await db.close();
    },
  };
}

/** Sites and documents share one database here. Safe to run from several servers at once. */
export async function migrateAll(db: Sql): Promise<void> {
  await migrate(db, "control");
  await migrate(db, "site_data");
}

type Database = Sql & { close(): void | Promise<void> };

// Loaded when used: most servers need neither the Azure SDK nor a Postgres client.
async function openDatabase({ databaseUrl, databasePool, dataDir }: Settings): Promise<Database> {
  if (!databaseUrl) return openSqlite(join(dataDir, "agent-sites.db"));
  return (await import("./postgres.ts")).openPostgres(databaseUrl, databasePool);
}

async function openBlobs({ blobs, dataDir }: Settings): Promise<Blobs> {
  switch (blobs.kind) {
    case "files":
      return fileBlobs(join(dataDir, "blobs"));
    case "s3": {
      const { awsCredentials, s3Blobs } = await import("./blobs/s3.ts");
      return s3Blobs({ ...blobs, credentials: awsCredentials(process.env) });
    }
    case "azure":
      return (await import("./blobs/azure.ts")).azureBlobs(blobs.account, blobs.container);
  }
}
