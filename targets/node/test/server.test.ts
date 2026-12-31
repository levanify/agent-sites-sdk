import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function start(port: number) {
  const { command, args, env } = server({ PORT: String(port) });
  const running = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let logged = "";
  running.stderr.on("data", (text) => {
    logged += text;
  });
  const exited = once(running, "exit");
  await once(running.stdout, "data");
  return { running, exited, logged: () => logged };
}

/** All of an answer that says how long it is. */
async function read(socket: Socket) {
  let text = "";
  for await (const chunk of socket) {
    text += chunk;
    const [head = "", body] = text.split("\r\n\r\n");
    const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? Number.NaN);
    if (body !== undefined && Buffer.byteLength(body) >= length) break;
  }
  return text;
}

test("a stop waits for the request under way, not for its connection to go idle", async () => {
  const port = await freePort();
  const { running, exited } = await start(port);
  const socket = connect(port, "127.0.0.1");
  // Like a load balancer, this keeps its connection open. The body is still on its way.
  const headers = [
    `Host: localhost:${port}`,
    `Origin: http://localhost:${port}`,
    "Content-Type: application/x-www-form-urlencoded",
    "Content-Length: 5",
  ];
  socket.write(`POST /access/signin HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\nkey`);
  await sleep(300);
  expect(socket.readableLength).toBe(0);
  running.kill("SIGTERM");
  await sleep(300);
  const answered = once(socket, "data");
  socket.write("=x");
  expect(String((await answered)[0])).toMatch(/^HTTP\/1\.1 \d+/);
  expect(await exited).toEqual([0, null]);
}, 30_000);

/** The key of an agent that the owner connects. */
async function agentKey(app: string) {
  const signedIn = await fetch(`${app}/access/signin`, {
    ...{ method: "POST", redirect: "manual", headers: { origin: app } },
    body: new URLSearchParams({ key: ownerKey, return: "/" }),
  });
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const connecting = await (await fetch(`${app}/connect`, { headers: { cookie } })).text();
  return /\bme_[\w-]+/.exec(connecting)?.[0];
}

test("a client that leaves in a message, or sends too much to sign in, is no fault of ours", async () => {
  const port = await freePort();
  const app = `http://localhost:${port}`;
  const { running, exited, logged } = await start(port);
  const key = await agentKey(app);
  const socket = connect(port, "127.0.0.1");
  const headers = [
    `Host: localhost:${port}`,
    `Authorization: Bearer ${key}`,
    "Content-Type: application/json",
    "Accept: application/json, text/event-stream",
    "Content-Length: 5000",
  ];
  socket.write(`POST /mcp HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n{"json`);
  await sleep(500);
  socket.destroy();
  await sleep(500);

  // Without a length it is refused only while it is read.
  const tooLarge = await fetch(`${app}/access/signin`, {
    ...{ method: "POST", headers: { origin: app }, duplex: "half" },
    body: new Blob(["key=", "a".repeat(3_000_000)]).stream(),
  });
  expect(tooLarge.status).toBe(413);
  running.kill("SIGTERM");
  await exited;
  expect(logged()).toBe("");
}, 30_000);

test("what an agent was saving when the server was told to stop is answered, and there afterwards", async () => {
  const port = await freePort();
  const app = `http://localhost:${port}`;
  const first = await start(port);
  const key = await agentKey(app);
  const headers = {
    ...{ authorization: `Bearer ${key}`, "content-type": "application/json" },
    accept: "application/json, text/event-stream",
  };
  const call = (name: string, args: object) =>
    JSON.stringify({
      ...{ jsonrpc: "2.0", id: 1, method: "tools/call" },
      params: { name, arguments: args },
    });

  const body = call("create_site", { name: "Saved while stopping" });
  const socket = connect(port, "127.0.0.1");
  const lines = Object.entries({ ...headers, host: `localhost:${port}` }).map((at) =>
    at.join(": "),
  );
  socket.write(
    `POST /mcp HTTP/1.1\r\n${lines.join("\r\n")}\r\ncontent-length: ${body.length}\r\n\r\n${body.slice(0, 20)}`,
  );
  await sleep(300);
  first.running.kill("SIGTERM");
  await sleep(300);
  socket.write(body.slice(20));
  const answer = await read(socket);
  expect(answer).toMatch(/^HTTP\/1\.1 200/);
  expect(answer).toContain("Saved while stopping");
  expect(await first.exited).toEqual([0, null]);

  const second = await start(port);
  const listed = await fetch(`${app}/mcp`, {
    ...{ method: "POST", headers, body: call("list_sites", {}) },
  });
  expect(await listed.text()).toContain("Saved while stopping");
  second.running.kill("SIGTERM");
  expect(await second.exited).toEqual([0, null]);
}, 60_000);
