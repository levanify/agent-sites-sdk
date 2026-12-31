import { ConfigError } from "@agent-sites/core";
import { Cause, Effect, Exit, Fiber, Redacted } from "effect";
import { startServer } from "./server.ts";
import { readSettings, type Settings } from "./settings.ts";

/** Container platforms kill the process 30 seconds after SIGTERM. */
const SHUTDOWN_MS = 25_000;

const program = Effect.gen(function* () {
  // The database and key file are for this user only.
  process.umask(0o077);
  const settings = yield* readSettings();
  yield* startServer(settings);
  announce(settings);
  return yield* Effect.never;
});

function announce({ config, databaseUrl, blobs, madeOwnerKey, dataDir }: Settings) {
  const { appOrigin, sitesHost } = config;
  const database = databaseUrl ? "Postgres" : `SQLite in ${dataDir}`;
  console.log(`Agent Sites is running at ${appOrigin}`);
  console.log(`Sites are served at ${appOrigin.split("//")[0]}//{name}.${sitesHost}`);
  console.log(`Data: ${database}. Files: ${blobs.kind}.`);
  if (madeOwnerKey)
    console.log(
      `\nSign in at ${appOrigin} with the owner key:\n  ${Redacted.value(madeOwnerKey)}\n`,
    );
}

let stopping = false;
const running = Effect.runFork(Effect.scoped(program));
running.addObserver((exit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) process.exit(0);
  const error = Cause.squash(exit.cause);
  console.error(error instanceof ConfigError ? `Cannot start. ${error.message}` : error);
  process.exit(1);
});

const stop = () => {
  if (stopping) process.exit(1);
  stopping = true;
  console.log("Stopping: finishing requests in progress");
  setTimeout(() => process.exit(1), SHUTDOWN_MS).unref();
  Effect.runFork(Fiber.interrupt(running));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
