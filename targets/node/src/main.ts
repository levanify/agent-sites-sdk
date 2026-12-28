import { ConfigError } from "@agent-sites/core";
import { startServer } from "./server.ts";
import { readSettings, type Settings } from "./settings.ts";

/** Container platforms kill the process 30 seconds after SIGTERM. */
const SHUTDOWN_MS = 25_000;

async function main() {
  // The database and key file are for this user only.
  process.umask(0o077);
  const settings = readSettings(process.env);
  const server = await startServer(settings);
  announce(settings);

  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("Stopping: finishing requests in progress");
    setTimeout(() => process.exit(1), SHUTDOWN_MS).unref();
    await server.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

function announce({ config, databaseUrl, blobs, showOwnerKey, dataDir }: Settings) {
  const database = databaseUrl ? "Postgres" : `SQLite in ${dataDir}`;
  console.log(`Agent Sites is running at ${config.appOrigin}`);
  console.log(`Sites are served at ${config.appOrigin.split("//")[0]}//{name}.${config.sitesHost}`);
  console.log(`Data: ${database}. Files: ${blobs.kind}.`);
  if (config.access) console.log(`People sign in at Agent Access: ${config.access.url}`);
  if (!showOwnerKey) return;
  console.log(
    `\nSign in at ${config.appOrigin}/signin with the owner key:\n  ${config.ownerKey}\n`,
  );
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? `Cannot start. ${error.message}` : error);
  process.exit(1);
});
