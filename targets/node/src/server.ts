import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  Blobs,
  Control,
  certain,
  handle,
  logs,
  migrate,
  Outbound,
  Settings as PlatformSettings,
  platformLayer,
  SiteData,
  type Sql,
  tick,
} from "@agent-sites/core";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { fileBlobs } from "./blobs/files.ts";
import { serveHttp } from "./http.ts";
import { createOutbound } from "./outbound.ts";
import type { Settings } from "./settings.ts";
import { openSqlite } from "./sqlite.ts";

const TICK_MS = 60_000;

/**
 * Runs until its scope closes. Then it takes no new requests, lets those under way and the tick
 * finish, sends what agents did, and closes the database.
 */
export const startServer = Effect.fn("startServer")(function* (settings: Settings) {
  mkdirSync(settings.dataDir, { recursive: true });
  const services = yield* Layer.build(serverLayer(settings));
  const start = Effect.gen(function* () {
    yield* keepTicking;
    return yield* serveHttp(handle, {
      ...{ port: settings.port, trustProxy: settings.trustProxy },
      scheme: settings.config.appOrigin.startsWith("https:") ? "https:" : "http:",
    });
  });
  return yield* Effect.provide(start, services);
});

/** Everything that requests and the tick need. */
const serverLayer = (settings: Settings) =>
  platformLayer.pipe(
    Layer.provideMerge(Layer.succeed(PlatformSettings, settings.config)),
    Layer.provideMerge(settings.people),
    Layer.provideMerge(
      Layer.mergeAll(
        databaseLayer(settings),
        Layer.effect(Blobs, openBlobs(settings)),
        Layer.succeed(Outbound, createOutbound()),
      ),
    ),
    Layer.provideMerge(logs),
  );

/** The next tick is set only when this one is done, so they never overlap. */
const keepTicking = Effect.gen(function* () {
  const stopping = yield* Deferred.make<void>();
  /** True when the server stops first. */
  const pause = (delay: number) =>
    Effect.raceFirst(
      Effect.as(Effect.sleep(delay), false),
      Effect.as(Deferred.await(stopping), true),
    );
  const running = yield* Effect.forkScoped(
    Effect.gen(function* () {
      let isStopping = yield* pause(1_000);
      while (!isStopping) {
        const done = yield* Effect.exit(tick);
        if (Exit.isFailure(done)) yield* Effect.logError("Scheduled refresh failed:", done.cause);
        isStopping = yield* pause(TICK_MS);
      }
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.andThen(Deferred.succeed(stopping, undefined), Fiber.await(running)),
  );
});

/** Sites and documents share one database here. Safe to run from several servers at once. */
export const migrateAll = (db: Sql) =>
  Effect.andThen(migrate(db, "control"), migrate(db, "site_data"));

const databaseLayer = (settings: Settings) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const db = yield* openDatabase(settings);
      yield* migrateAll(db);
      return Layer.merge(Layer.succeed(Control, db), Layer.succeed(SiteData, { of: () => db }));
    }),
  );

// Loaded when used: most servers need neither the Azure SDK nor a Postgres client.
const openDatabase = Effect.fnUntraced(function* (settings: Settings) {
  const { databaseUrl, databasePool, dataDir } = settings;
  if (!databaseUrl) return yield* openSqlite(join(dataDir, "agent-sites.db"));
  const { openPostgres } = yield* certain(() => import("./postgres.ts"));
  return yield* openPostgres(databaseUrl, databasePool);
});

const openBlobs = Effect.fnUntraced(function* ({ blobs, dataDir }: Settings) {
  switch (blobs.kind) {
    case "files":
      return fileBlobs(join(dataDir, "blobs"));
    case "s3": {
      const { awsCredentials, s3Blobs } = yield* certain(() => import("./blobs/s3.ts"));
      return s3Blobs(blobs, yield* awsCredentials(blobs.account));
    }
    case "azure": {
      const { azureBlobs } = yield* certain(() => import("./blobs/azure.ts"));
      return yield* azureBlobs(blobs.account, blobs.container);
    }
  }
});
