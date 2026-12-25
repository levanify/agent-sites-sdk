import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { journey } from "@agent-sites/core/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createBucket, needs, s3Keys } from "./support.ts";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const ownerKey = "an-owner-key-for-this-test-only";
const folder = await mkdtemp(join(tmpdir(), "agent-sites-server-"));
afterAll(() => rm(folder, { recursive: true }));

beforeAll(() => {
  execFileSync("pnpm", ["run", "build"], { cwd, stdio: "pipe" });
}, 60_000);

const server = (env: Record<string, string>) => ({
  command: process.execPath,
  args: ["dist/main.js"],
  cwd,
  env: { DATA_DIR: folder, OWNER_KEY: ownerKey, ...env },
  ownerKey,
});

journey("The Node server, as built, on SQLite and a folder", async () => server({}));

const databaseUrl = needs("TEST_DATABASE_URL", "The Node server on Postgres and S3");
const s3 = process.env.TEST_S3_ENDPOINT;
if (databaseUrl && s3)
  journey("The Node server, as built, on Postgres and S3", async () => {
    await createBucket(s3, "journey");
    return server({
      DATABASE_URL: databaseUrl,
      BLOBS: "s3",
      S3_BUCKET: "journey",
      S3_REGION: "us-east-1",
      S3_ENDPOINT: s3,
      AWS_ACCESS_KEY_ID: s3Keys.accessKeyId,
      AWS_SECRET_ACCESS_KEY: s3Keys.secretAccessKey,
    });
  });

test("generated keys are readable by their owner only", async () => {
  const file = join(folder, "keys.json");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, "utf8"))).toHaveProperty("MASTER_KEY");
});

test("a stop waits for the request under way, not for its connection to go idle", async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  const { command, args, env } = server({ PORT: String(port) });
  const running = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(running, "exit");
  await once(running.stdout, "data");
  const socket = connect(port, "127.0.0.1");
  // Like a load balancer, this keeps its connection open. The body is still on its way.
  const headers = [
    `Host: localhost:${port}`,
    `Origin: http://localhost:${port}`,
    "Content-Type: application/x-www-form-urlencoded",
    "Content-Length: 5",
  ];
  socket.write(`POST /access/signin HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\nkey`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(socket.readableLength).toBe(0);
  running.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const answered = once(socket, "data");
  socket.write("=x");
  expect(String((await answered)[0])).toMatch(/^HTTP\/1\.1 \d+/);
  expect(await exited).toEqual([0, null]);
}, 30_000);
