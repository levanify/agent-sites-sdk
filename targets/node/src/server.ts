import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Blobs, Changes, createPlatform, migrate, type Sql } from "@agent-sites/core";
import { fileBlobs } from "./blobs/files.ts";
import { txtRecords } from "./dns.ts";
import { createHttpServer } from "./http.ts";
import { createOutbound } from "./outbound.ts";
import type { Settings } from "./settings.ts";
import { openSqlite } from "./sqlite.ts";

const TICK_MS = 60_000;

export interface RunningServer {
  port: number;
  /** Stop accepting, let running requests, the tick and deferred work finish, close the database. */
  close(): Promise<void>;
}

export async function startServer(settings: Settings): Promise<RunningServer> {
  mkdirSync(settings.dataDir, { recursive: true });
  const db = await openDatabase(settings);
  await migrateAll(db);

  // Several servers may share Postgres, so ours is not the only one that changes it.
  const changes = new Changes(settings.databaseUrl ? db : undefined);
  const deferred = new Set<Promise<unknown>>();
  const platform = createPlatform(
    {
      control: db,
      siteData: (siteId) => changes.announcing(db, siteId),
      nextChange: (siteId, ms) => changes.next(siteId, ms),
      blobs: await openBlobs(settings),
      outbound: createOutbound(),
      txtRecords,
      now: () => new Date(),
      defer(work) {
        const tracked = work
          .catch((error) => console.error("Background work failed:", error))
          .finally(() => deferred.delete(tracked));
        deferred.add(tracked);
      },
    },
    settings.config,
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
      changes.close();
      // Otherwise a connection that has just been answered stays open for minutes, and so do we.
      server.keepAliveTimeout = 1;
      await new Promise((resolve) => server.close(resolve));
      await ticking;
      await Promise.all(deferred);
      await db.close();
    },
  };
}

/** Accounts, sites and documents share one database here. Safe to run from several servers at once. */
export async function migrateAll(db: Sql): Promise<void> {
  await migrate(db, "control");
  await migrate(db, "site_data");
  await migrate(db, "auth");
}

type Database = Sql & { close(): void | Promise<void> };

// Loaded when used: most servers need neither the Azure SDK nor a Postgres client.
async function openDatabase({ databaseUrl, dataDir }: Settings): Promise<Database> {
  if (!databaseUrl) return openSqlite(join(dataDir, "agent-sites.db"));
  return (await import("./postgres.ts")).openPostgres(databaseUrl);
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
