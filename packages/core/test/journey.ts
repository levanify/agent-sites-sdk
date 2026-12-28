/**
 * One person and one agent use a running server, over HTTP only: sign in, connect, build a site,
 * open it, write data, move it, and find it all there after a restart.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { LIMITS } from "@agent-sites/format";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { packTar } from "modern-tar";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

/** Must run at http://localhost:{PORT}, with sites at *.localhost:{PORT}. */
export interface ServerProcess {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  ownerKey: string;
}

export function journey(name: string, prepare: () => Promise<ServerProcess>) {
  describe(name, { timeout: 120_000 }, () => {
    let settings: ServerProcess;
    let server: Awaited<ReturnType<typeof start>>;
    let port: number;
    let app: string;
    beforeAll(async () => {
      settings = await prepare();
      port = await freePort();
      app = `http://localhost:${port}`;
      server = await start(settings, port);
    }, 120_000);
    afterAll(() => server?.stop());

    const person = createBrowser();
    let key = "";
    let site: { id: string; slug: string; url: string };

    test("any host may ask for its health, and nothing else", async () => {
      const at = (path: string) => send(new Request(`http://10.0.0.7:${port}${path}`));
      expect((await at("/healthz")).status).toBe(200);
      expect((await at("/")).status).toBe(404);
    });

    test("the owner key signs in, a wrong one does not", async () => {
      const signIn = (key: string) =>
        person.post(`${app}/signin`, { key, name: "Ann", email: "ann@example.com", return: "/" });
      expect((await signIn("wrong")).status).toBe(403);
      const home = await signIn(settings.ownerKey);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("Ann");
    });

    test("an agent with a key builds and publishes a site", async () => {
      const page = await person.post(`${app}/connect`, [
        ["do", "create-key"],
        ["name", "Journey"],
        ["where", "all"],
        ["scope", "read"],
        ["scope", "write"],
        ["scope", "publish"],
      ]);
      key = /\bask_[a-z0-9]+/.exec(await page.text())?.[0] ?? "";
      expect(key).not.toBe("");

      const open = { read: "anyone", create: "anyone" };
      const created = await agent(app, key, "create_site", {
        name: "Journey",
        files: [
          { path: "index.html", content: "<h1>Köln 😀</h1>" },
          {
            path: "site.json",
            content: JSON.stringify({
              format: 1,
              name: "Journey",
              collections: { notes: { access: open } },
              webhooks: { tell: { url: "https://hooks.example.com/in", collection: "notes" } },
            }),
          },
        ],
      });
      site = created as typeof site;
      await agent(app, key, "publish_site", { site: site.id });
      await agent(app, key, "write_data", {
        site: site.id,
        writes: [{ op: "create", collection: "notes", id: "a", data: { text: "from the agent" } }],
      });
    });

    test("a private site opens only after the console vouches for the person", async () => {
      const page = await person.get(`${site.url}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("<h1>Köln 😀</h1>");
      const cached = await person.get(`${site.url}/`, {
        "if-none-match": page.headers.get("etag") ?? "",
      });
      expect(cached.status).toBe(304);
      const stranger = await createBrowser().get(`${site.url}/`);
      expect(stranger.url).toContain(`${app}/signin`);
    });

    test("the page reads and writes documents", async () => {
      const written = await send(
        new Request(`${site.url}/_sites/data`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(site.url).origin,
            cookie: person.cookies(site.url),
          },
          body: JSON.stringify({
            writes: [
              { op: "create", collection: "notes", id: "b", data: { text: "from the page" } },
            ],
          }),
        }),
      );
      expect(written.status).toBe(200);
      expect(await notes()).toEqual(["from the agent", "from the page"]);
    });

    test("a webhook keeps what changed until the owner allows its host", async () => {
      const state = async () =>
        ((await agent(app, key, "get_site", { site: site.id })) as { webhooks: object[] }).webhooks;
      await expect
        .poll(state, { timeout: 15_000, interval: 300 })
        .toMatchObject([{ name: "tell", state: "waiting", unsent: 2 }]);
    });

    const largest = randomBytes(LIMITS.fileBytes);
    test("a folder close to the size limit goes in, is served, and moves to a new site", async () => {
      const { url } = (await agent(app, key, "get_upload_link", {
        site: site.id,
        base_version: 1,
        message: "Pictures",
      })) as { url: string };
      const sizes: number[] = [];
      for (let left = LIMITS.siteBytes - 1024 * 1024; left > 0; left -= LIMITS.fileBytes)
        sizes.push(Math.min(left, LIMITS.fileBytes));
      const body = gzipSync(
        await packTar(
          sizes.map((size, n) => ({
            header: { name: `media/${n}.bin`, size, type: "file" as const },
            body: n === 0 ? largest : randomBytes(size),
          })),
        ),
        { level: 1 },
      );
      const uploaded = await send(new Request(url, { method: "PUT", body }));
      expect([uploaded.status, await uploaded.text()]).toEqual([
        200,
        JSON.stringify({ version: 2, files: sizes.length + 2 }),
      ]);
      await agent(app, key, "publish_site", { site: site.id, version: 2 });
      await expectLargest(site.url);

      const download = (await agent(app, key, "get_download_link", {
        site: site.id,
        include_data: true,
      })) as { url: string };
      const archive = await (await send(new Request(download.url))).arrayBuffer();
      const imported = await send(
        new Request(`${app}/transfer/import?name=Copy`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}` },
          body: archive,
        }),
      );
      expect(imported.status, await imported.clone().text()).toBe(201);
      const copy = (await imported.json()) as typeof site;
      const query = { site: copy.id, collection: "notes", order_by: "text" };
      expect(JSON.stringify(await agent(app, key, "query_data", query))).toContain("from the page");
    });

    test("a restart loses nothing: sessions, keys, files and documents", async () => {
      await server.stop();
      await expect(send(new Request(`${app}/healthz`))).rejects.toThrow();
      server = await start(settings, port);
      expect(await (await person.get(`${app}/`)).text()).toContain("Journey");
      expect(await notes()).toEqual(["from the agent", "from the page"]);
      await expectLargest(site.url);
      expect(await agent(app, key, "get_site", { site: site.slug })).toMatchObject({
        draft_version: 2,
        live_version: 2,
      });
    });

    async function notes() {
      const query = encodeURIComponent(JSON.stringify({ orderBy: "text" }));
      const response = await person.get(`${site.url}/_sites/data/notes?q=${query}`);
      const { documents } = (await response.json()) as { documents: { data: { text: string } }[] };
      return documents.map((document) => document.data.text);
    }

    async function expectLargest(url: string) {
      const file = await person.get(`${url}/media/0.bin`);
      expect(file.status).toBe(200);
      expect(Buffer.from(await file.arrayBuffer()).equals(largest)).toBe(true);
    }
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Runs the server until `stop`. The whole process group ends, because some start children. */
async function start({ command, args, cwd, env }: ServerProcess, port: number) {
  const child: ChildProcess = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk) => {
      output += chunk;
    });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-(child.pid as number), name);
    } catch {} // Already gone.
  };
  const stop = async () => {
    signal("SIGTERM");
    await Promise.race([exited, sleep(15_000)]);
    signal("SIGKILL");
  };
  for (const deadline = Date.now() + 90_000; ; await sleep(200)) {
    const ready = await send(new Request(`http://localhost:${port}/healthz`)).catch(() => null);
    if (ready?.ok) return { stop };
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error(`The server did not start:\n${output}`);
    }
  }
}

/** To this machine whatever the host name says: not every system resolves *.localhost. */
async function send(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: url.port,
        method: request.method,
        path: url.pathname + url.search,
        headers: {
          ...Object.fromEntries(request.headers),
          host: url.host,
          "content-length": body?.length ?? 0,
        },
        agent: false,
      },
      (incoming) => {
        const status = incoming.statusCode as number;
        const headers = new Headers();
        for (const [name, values] of Object.entries(incoming.headersDistinct))
          for (const value of values ?? []) headers.append(name, value);
        const empty = status === 204 || status === 304;
        if (empty) incoming.resume();
        const content = empty ? null : (Readable.toWeb(incoming) as ReadableStream);
        resolve(new Response(content, { status, headers }));
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

/** Keeps cookies by host and follows redirects, as a browser does. */
function createBrowser() {
  const jars = new Map<string, Map<string, string>>();
  const cookies = (url: string) =>
    [...(jars.get(new URL(url).host) ?? [])].map(([name, value]) => `${name}=${value}`).join("; ");

  async function visit(url: string, init: RequestInit): Promise<Response & { url: string }> {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookies(url));
    const response = await send(new Request(url, { ...init, headers }));
    const { host } = new URL(url);
    const jar = jars.get(host) ?? new Map<string, string>();
    jars.set(host, jar);
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) as unknown as string[];
      jar.set(name as string, value as string);
    }
    const location = response.headers.get("location");
    if (!location) return Object.defineProperty(response, "url", { value: url });
    await response.body?.cancel();
    return visit(new URL(location, url).href, {});
  }
  return {
    cookies,
    get: (url: string, headers: Record<string, string> = {}) => visit(url, { headers }),
    post: (url: string, form: Record<string, string> | string[][]) =>
      visit(url, {
        method: "POST",
        headers: { origin: new URL(url).origin },
        body: new URLSearchParams(form as Record<string, string>),
      }),
  };
}

async function agent(app: string, key: string, tool: string, args: object): Promise<unknown> {
  const client = new Client({ name: "journey", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${app}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
      fetch: (url, init) => send(new Request(url, init)),
    }),
  );
  try {
    const result = await client.callTool({ name: tool, arguments: args as never });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent;
  } finally {
    await client.close();
  }
}
