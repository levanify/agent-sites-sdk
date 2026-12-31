import { ConfigError } from "@agent-sites/core";
import { Cause, Console, Effect, Exit, Fiber, Redacted } from "effect";
import { startServer } from "./server.ts";
import { readSettings, type Settings } from "./settings.ts";

/** Container platforms kill the process 30 seconds after SIGTERM. */
const SHUTDOWN_MS = 25_000;

const announce = ({ config, databaseUrl, blobs, madeOwnerKey, dataDir }: Settings) => {
  const { appOrigin, sitesHost } = config;
  const database = databaseUrl ? "Postgres" : `SQLite in ${dataDir}`;
  const lines = [
    `Agent Sites is running at ${appOrigin}`,
    `Sites are served at ${appOrigin.split("//")[0]}//{name}.${sitesHost}`,
    `Data: ${database}. Files: ${blobs.kind}.`,
    ...(madeOwnerKey
      ? [`\nSign in at ${appOrigin} with the owner key:\n  ${Redacted.value(madeOwnerKey)}\n`]
      : []),
  ];
  return Console.log(lines.join("\n"));
};

const program = Effect.gen(function* () {
  // The database and key file are for this user only.
  process.umask(0o077);
  const settings = yield* readSettings();
  yield* startServer(settings);
  yield* announce(settings);
  return yield* Effect.never;
});

const wasAsked = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause);

const say = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit) || wasAsked(exit)) return Effect.void;
  const error = Cause.squash(exit.cause);
  return Console.error(error instanceof ConfigError ? `Cannot start. ${error.message}` : error);
};

let stopping = false;
const running = Effect.runFork(Effect.onExit(Effect.scoped(program), say));
running.addObserver((exit) => process.exit(wasAsked(exit) ? 0 : 1));

const stop = () => {
  if (stopping) process.exit(1);
  stopping = true;
  const late = Effect.andThen(
    Effect.sleep(SHUTDOWN_MS),
    Effect.sync(() => process.exit(1)),
  );
  Effect.runFork(
    Console.log("Stopping: finishing requests in progress").pipe(
      Effect.andThen(Effect.race(Fiber.interrupt(running), late)),
    ),
  );
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
