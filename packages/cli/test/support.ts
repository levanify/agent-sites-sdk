/** The real platform behind a real port, and the built CLI run as a person would run it. */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { AccountsService, Scope, UserActor } from "../../core/src/contracts.ts";
import { createPlatform, type Platform } from "../../core/src/platform.ts";
import { testConfig, testPorts } from "../../core/test/support.ts";

export interface TestServer {
  origin: string;
  platform: Platform;
  owner: UserActor;
  key(scopes?: Scope[]): Promise<string>;
  /** Every request, as "METHOD path authorization". */
  seen: string[];
  /** Does the next request with this method, then drops the connection instead of answering. */
  loseReplyTo(method: string): void;
  close(): Promise<void>;
}

export async function startServer(): Promise<TestServer> {
  let platform: Platform;
  const seen: string[] = [];
  let losing: string | null = null;
  const http: Server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const { method = "GET", url, headers } = incoming;
    seen.push(`${method} ${url} ${headers.authorization ?? ""}`);
    const response = await platform.fetch(
      new Request(`http://${headers.host}${url}`, {
        method,
        headers: headers as Record<string, string>,
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      }),
    );
    if (method === losing) {
      losing = null;
      outgoing.destroy();
      return;
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const host = `localhost:${(http.address() as AddressInfo).port}`;
  const origin = `http://${host}`;
  const ports = await testPorts();
  ports.clock = new Date();
  platform = createPlatform(ports, { ...testConfig, appOrigin: origin, sitesHost: host });

  const signedIn = await platform.fetch(
    new Request(`${origin}/signin`, {
      method: "POST",
      headers: { origin, "x-forwarded-for": "203.0.113.1" },
      body: new URLSearchParams({
        ...{ key: "test-owner-key", name: "Olive Owner", email: "olive@example.com" },
      }),
    }),
  );
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  const owner = await platform.services.auth.currentUser(
    new Request(origin, { headers: { cookie } }),
  );
  if (!owner) throw new Error(`Could not sign in: ${signedIn.status}`);

  return {
    ...{ origin, platform, owner, seen },
    async key(scopes = ["read", "write", "publish"]) {
      const input = { name: "Laptop", scopes, siteIds: null };
      return (await (platform.services.accounts as AccountsService).createApiKey(owner, input)).key;
    },
    loseReplyTo(method) {
      losing = method;
    },
    close: () =>
      new Promise((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

export const run = (command: string, args: string[], options: { cwd?: string } = {}) =>
  finish(spawn(command, args, options));

export interface Result {
  code: number | null;
  out: string;
  err: string;
}

function finish(child: ReturnType<typeof spawn>): Promise<Result> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk) => (out += chunk));
    child.stderr?.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

/** `home` stands in for the person's home folder, so a test never sees the real one. */
export function shell(home: string, cwd: string) {
  return (args: string[], options: { input?: string; env?: Record<string, string> } = {}) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, ...options.env },
    });
    child.stdin.end(options.input ?? "");
    return finish(child);
  };
}
