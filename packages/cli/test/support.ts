/** The real platform behind a real port, and the built CLI run as a person would run it. */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Scope, UserActor } from "../../core/src/contracts.ts";
import { actor, crowd } from "../../core/test/crowd.ts";
import { createPlatform, type Platform } from "../../core/test/promises.ts";
import { testConfig, testPorts } from "../../core/test/support.ts";

export interface TestServer {
  origin: string;
  platform: Platform;
  owner: UserActor;
  key(scopes?: Scope[]): string;
  /** Every request, as "METHOD path authorization". */
  seen: string[];
  /** Does the next request with this method, then drops the connection instead of answering. */
  loseReplyTo(method: string): void;
  /** From now on it answers as if it had stored this document, and does not. */
  loseDocument(id: string): Promise<unknown>;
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
  const config = { ...testConfig, appOrigin: origin, sitesHost: host };
  const { people, ann } = crowd(config);
  platform = createPlatform(ports, config, people);
  const owner = await actor(people, ann.id);

  return {
    ...{ origin, platform, owner, seen },
    key: (scopes = ["read", "write", "publish"]) => people.allow(owner.userId, { scopes }),
    loseReplyTo(method) {
      losing = method;
    },
    loseDocument: (id) =>
      ports.siteData("any").batch([
        {
          sql: `CREATE TRIGGER lose AFTER UPDATE OF collection ON documents WHEN NEW.id = '${id}'
            BEGIN DELETE FROM documents WHERE id = NEW.id; END`,
        },
      ]),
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

/** Its `engines` promise an older Node than this repository uses. CI names one in CLI_NODE at night. */
const NODE = process.env.CLI_NODE ?? process.execPath;

/** `home` stands in for the person's home folder, so a test never sees the real one. */
export function shell(home: string, cwd: string) {
  return (args: string[], options: { input?: string; env?: Record<string, string> } = {}) => {
    const child = spawn(NODE, [CLI, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, ...options.env },
    });
    child.stdin.end(options.input ?? "");
    return finish(child);
  };
}
