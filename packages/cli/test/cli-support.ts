import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, onTestFinished, vi } from "vitest";
import { shell, startServer, type TestServer } from "./support.ts";

// Each command is a process of its own, which is slow on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

export const TRIP = fileURLToPath(new URL("../../../examples/china-trip", import.meta.url));

export let base: string;
export let server: TestServer;
export let cli: ReturnType<typeof shell>;
const servers: TestServer[] = [];

export async function newServer() {
  const started = await startServer();
  servers.push(started);
  return started;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "agent-sites-cli-"));
  await mkdir(join(base, "home"));
  cli = shell(join(base, "home"), base);
  server = await newServer();
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((started) => started.close()));
  await rm(base, { recursive: true, force: true });
});

export const at = (path: string) => join(base, path);
export async function put(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), text);
  }
}
export const read = (path: string) => readFile(at(path), "utf8");
/** What the commands print with --json. Each prints some of these. */
interface Printed {
  id: string;
  name: string;
  site: { id: string };
  sites: unknown[];
  changed: string[];
  hidden: string[];
  findings: { level: string; path: string; message: string }[];
  collections: Record<string, number>;
  compared: { what: string; same: boolean; copy: { count: number } }[];
  inTheWay: string[];
  error: { code: string; message: string } & Pick<
    Printed,
    "findings" | "changed" | "inTheWay" | "compared"
  >;
}
export const json = async (args: string[]) => {
  const { out, err, code } = await cli([...args, "--json"]);
  expect(err).toBe("");
  return { code, ...(JSON.parse(out) as Printed) };
};
export const signIn = async (to = server) =>
  expect(await cli(["login", to.origin], { input: `${to.key()}\n` })).toMatchObject({
    code: 0,
  });

/** A server that has one site, and answers every download with this archive. */
export async function stub(slug: string, archive: Uint8Array) {
  const http = createServer((request, response) => {
    request.resume();
    if (request.url?.startsWith("/transfer")) return void response.end(archive);
    const structuredContent = { id: "x", slug, name: "n", url: `${origin}/transfer/t`, sites: [] };
    const result = { content: [], structuredContent };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void http.close());
  const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  await mkdir(at("work"), { recursive: true });
  const env = { AGENT_SITES_URL: origin, AGENT_SITES_KEY: "k" };
  return (args: string[]) => shell(at("home"), at("work"))(args, { env });
}
