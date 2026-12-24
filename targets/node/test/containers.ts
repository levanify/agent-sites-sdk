/** Starts Postgres, an S3 server and Azurite, runs the tests against them, and removes them. */
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const started: string[] = [];

function start(name: string, port: number, ...args: string[]): string {
  docker(
    "run",
    "--detach",
    "--rm",
    "--memory",
    "1g",
    "--name",
    name,
    "--publish",
    `127.0.0.1::${port}`,
    ...args,
  );
  started.push(name);
  return docker("port", name, String(port)).split("\n")[0] as string;
}

async function until(ready: () => Promise<unknown>) {
  for (let i = 0; ; i++)
    try {
      return await ready();
    } catch (error) {
      if (i === 240) throw error;
      await sleep(500);
    }
}

let status = 1;
try {
  // Not byte order, so a missing COLLATE shows up.
  const locale = "--locale-provider=icu --icu-locale=en-US";
  const postgres = start(
    "agent-sites-test-pg",
    5432,
    ...["--env", "POSTGRES_PASSWORD=test", "--env", `POSTGRES_INITDB_ARGS=${locale}`],
    "postgres:17-alpine",
  );
  const s3 = start(
    "agent-sites-test-s3",
    7070,
    ...["--env", "ROOT_ACCESS_KEY=agent-sites", "--env", "ROOT_SECRET_KEY=agent-sites-test"],
    ...[
      "versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158",
      "posix",
      "/tmp",
    ],
  );
  const azurite = start(
    "agent-sites-test-azurite",
    10000,
    "mcr.microsoft.com/azure-storage/azurite@sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec",
    ...["azurite-blob", "--blobHost", "0.0.0.0", "--skipApiVersionCheck"],
  );
  // Azurite's published account, the same on every machine.
  const key =
    "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
  const env = {
    TEST_DATABASE_URL: `postgres://postgres:test@${postgres}/postgres`,
    TEST_S3_ENDPOINT: `http://${s3}`,
    TEST_AZURE_CONNECTION_STRING: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${key};BlobEndpoint=http://${azurite}/devstoreaccount1;`,
  };
  await until(async () => {
    const client = new pg.Client(env.TEST_DATABASE_URL);
    await client.connect();
    await client.end();
  });
  await until(() => fetch(env.TEST_S3_ENDPOINT));
  await until(() => fetch(`http://${azurite}`));
  const tests = process.argv.slice(2);
  status =
    spawnSync("pnpm", ["exec", "vitest", "run", ...(tests.length ? tests : ["targets/node"])], {
      cwd: new URL("../../..", import.meta.url),
      env: { ...process.env, ...env },
      stdio: "inherit",
    }).status ?? 1;
} finally {
  if (started.length) docker("rm", "--force", ...started);
}
process.exit(status);
