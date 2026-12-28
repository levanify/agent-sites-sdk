/** Every test runs the bundled CLI against the real server code over HTTP. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createTarPacker, packTar } from "modern-tar";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import type { FileChange, ImportParts } from "../../core/src/contracts.ts";
import type { Archive } from "../src/archive.ts";
import { compare } from "../src/commands.ts";
import { run, shell, startServer, type TestServer } from "./support.ts";

// Each command is a process of its own, which is slow on a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const TRIP = fileURLToPath(new URL("../../../examples/china-trip", import.meta.url));

let base: string;
let server: TestServer;
let cli: ReturnType<typeof shell>;
const servers: TestServer[] = [];

beforeAll(async () => {
  const built = await run(process.execPath, ["--experimental-strip-types", "build.ts"], {
    cwd: PACKAGE,
  });
  expect(built.code, built.err).toBe(0);
});

async function newServer() {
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

const at = (path: string) => join(base, path);
async function put(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(at(path)), { recursive: true });
    await writeFile(at(path), text);
  }
}
const read = (path: string) => readFile(at(path), "utf8");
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
const json = async (args: string[]) => {
  const { out, err, code } = await cli([...args, "--json"]);
  expect(err).toBe("");
  return { code, ...(JSON.parse(out) as Printed) };
};
const signIn = async (to = server) =>
  expect(await cli(["login", to.origin], { input: `${await to.key()}\n` })).toMatchObject({
    code: 0,
  });

describe("signing in", () => {
  test("keeps the key in a file only its owner can read, and never prints it", async () => {
    const key = await server.key();
    // The address of the MCP endpoint is what people have at hand.
    const { code, out, err } = await cli(["login", `${server.origin}/mcp`], { input: key });
    expect(code).toBe(0);
    expect(out + err).not.toContain(key);
    const path = at("home/.config/agent-sites/config.json");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    expect((await cli(["list"])).code).toBe(0);
  });

  test("a key the server refuses is not saved", async () => {
    const { code, err } = await cli(["login", server.origin], { input: "ask_wrong" });
    expect(code).toBe(4);
    expect(err).toContain(`${server.origin}/connect`);
    expect((await cli(["list"])).code).toBe(4);
  });

  test("refuses plain http to another machine", async () => {
    const { code, err } = await cli(["login", "http://sites.example.com"], { input: "ask_x" });
    expect(code).toBe(2);
    expect(err).toContain("https://");
  });

  test("a folder that names another server never gets this server's key", async () => {
    await signIn();
    const other = await newServer();
    await put({
      "site.json": "{}",
      ".agent-sites.json": JSON.stringify({
        ...{ server: other.origin, site: "site_x", slug: "x", version: 1, files: {} },
      }),
    });
    const before = other.seen.length;
    const env = { AGENT_SITES_URL: server.origin, AGENT_SITES_KEY: await server.key() };
    expect((await cli(["push"], { env })).code).toBe(4);
    expect(other.seen.length).toBe(before);
  });
});

describe("working on a site from a folder", () => {
  beforeEach(() => signIn());

  test("create, edit, push and publish", async () => {
    await put({
      "trip/index.html": "<title>Trip</title><h1>One</h1>",
      "trip/.env": "SECRET=1",
      "trip/node_modules/x/index.js": "x",
    });
    const made = await json(["create", "trip"]);
    expect(made).toMatchObject({ code: 0, name: "Trip", draftVersion: 1, files: 2 });
    expect(JSON.parse(await read("trip/site.json"))).toEqual({ format: 1, name: "Trip" });

    expect(await json(["push", "trip"])).toMatchObject({ version: 1, changed: [] });
    await put({ "trip/index.html": "<h1>Two</h1>" });
    const pushed = await json(["push", "trip", "--publish", "-m", "Say two"]);
    expect(pushed).toMatchObject({
      version: 2,
      changed: ["index.html"],
      published: { version: 2 },
    });

    const { sites } = server.platform.services;
    const history = await sites.history(server.owner, made.id);
    expect(history[0]).toMatchObject({ number: 2, message: "Say two", live: true });
    const { files } = await sites.unchecked.version(made.id, 2);
    expect(Object.keys(files).sort()).toEqual(["index.html", "site.json"]);
    expect((await cli(["list"])).out).toMatch(/^trip\s+owner\s+private\s+live\s/);
  });

  test("a folder that holds an export is for import, with or without its data", async () => {
    await put({ "old/archive.json": "{}", "old/files/index.html": "<p>Hi</p>" });
    const { code, error } = await json(["create", "old"]);
    expect(code).toBe(2);
    expect(error.message).toContain("agent-sites import");
    expect((await json(["list"])).sites).toEqual([]);
  });

  test("an empty folder starts from a starter", async () => {
    const { code } = await cli(["create", "list", "--starter", "tracker", "--name", "Our list"]);
    expect(code).toBe(0);
    expect(JSON.parse(await read("list/site.json"))).toMatchObject({ name: "Our list" });
    expect((await json(["push", "list"])).changed).toEqual([]);
  });

  test("a conflict sends nothing, loses nothing and says what to do", async () => {
    await cli(["create", "mine", "--name", "Shared"]);
    await cli(["pull", "shared", "theirs"]);
    await put({ "theirs/index.html": "theirs", "mine/index.html": "mine" });
    expect((await cli(["push", "theirs"])).code).toBe(0);

    const { code, out, err } = await cli(["push", "mine"]);
    expect({ code, out }).toEqual({ code: 3, out: "" });
    expect(err).toContain("saved version 2 of shared after you took version 1");
    expect(err).toContain("agent-sites pull shared mine-latest");
    expect(await read("mine/index.html")).toBe("mine");
    expect(await json(["push", "mine"])).toMatchObject({
      code: 3,
      error: { code: "conflict", currentVersion: 2, baseVersion: 1, changed: ["index.html"] },
    });
    const { sites } = server.platform.services;
    const site = await sites.get(server.owner, "shared");
    expect(site.draftVersion).toBe(2);
  });

  test("a push whose reply was lost is finished by the next one", async () => {
    await put({ "mine/index.html": "one", "mine/old.txt": "old" });
    await cli(["create", "mine", "--name", "Shared"]);
    await rm(at("mine/old.txt"));
    await put({ "mine/index.html": "two" });
    server.loseReplyTo("PUT");
    expect((await cli(["push", "mine"])).code).toBe(1);

    expect(await json(["push", "mine", "--publish"])).toMatchObject({
      code: 0,
      version: 2,
      published: { version: 2 },
    });
    expect(await json(["push", "mine"])).toMatchObject({ code: 0, version: 2, changed: [] });
    const site = await server.platform.services.sites.get(server.owner, "shared");
    expect(site.draftVersion).toBe(2);
  });

  test("pull updates an untouched folder and refuses one with changes", async () => {
    await cli(["create", "a", "--name", "Shared"]);
    await cli(["pull", "shared", "b"]);
    await put({ "a/index.html": "new", "a/more.html": "more" });
    await cli(["push", "a"]);
    await put({ "b/notes.txt": "only here" });
    expect((await cli(["pull", "shared", "b"])).code).toBe(0);
    expect(await read("b/more.html")).toBe("more");
    expect(await read("b/notes.txt")).toBe("only here");

    await rm(at("a/more.html"));
    await cli(["push", "a"]);
    await put({ "b/index.html": "my edit" });
    const refused = await cli(["pull", "shared", "b"]);
    expect(refused.code).toBe(3);
    expect(refused.err).toContain("index.html");
    expect(await read("b/index.html")).toBe("my edit");

    await put({ "b/index.html": "new" });
    expect((await cli(["pull", "shared", "b"])).code).toBe(0);
    expect(existsSync(at("b/more.html"))).toBe(false);

    await put({ "other/file.txt": "x" });
    expect((await cli(["pull", "shared", "other"])).code).toBe(2);
  });

  test("a site cannot put hidden files on this disk", async () => {
    const { sites } = server.platform.services;
    const site = await sites.create(server.owner, { name: "Trap" });
    await sites.commit(server.owner, site.id, {
      baseVersion: 0,
      message: "x",
      changes: [
        { path: "site.json", content: '{"format":1,"name":"Trap"}' },
        { path: ".git/hooks/post-checkout", content: "evil" },
        { path: "a/.claude/settings.json", content: "{}" },
      ],
    });
    const { code, out } = await cli(["pull", "trap"]);
    expect(code).toBe(0);
    expect(out).toContain(".git/hooks/post-checkout");
    expect(existsSync(at("trap/.git"))).toBe(false);
    expect(existsSync(at("trap/a"))).toBe(false);
  });

  test("a symbolic link stops a push and a create, and is never followed", async () => {
    await put({ "private.txt": "private", "s/index.html": "<h1>x</h1>" });
    await cli(["create", "s"]);
    await symlink(at("private.txt"), at("s/leak.txt"));
    await symlink(at("home"), at("s/folder"));
    for (const args of [
      ["push", "s"],
      ["validate", "s"],
      ["import", "s"],
    ]) {
      const { code, error } = await json(args);
      expect([args, code]).toEqual([args, 1]);
      const paths = error.findings.map((finding: { path: string }) => finding.path);
      expect(paths.sort()).toEqual(["folder", "leak.txt"]);
    }
    const { sites } = await json(["list"]);
    expect(sites).toMatchObject([{ draft_version: 1 }]);
  });
});

/** Someone sends a folder, as a repository or an unpacked zip, and asks you to run a command in it. */
describe("in a folder that someone else prepared", () => {
  let id: string;
  const note = (files: Record<string, unknown>, to = server) =>
    JSON.stringify({ server: to.origin, site: id, slug: "trap", version: 1, files });

  beforeEach(async () => {
    await signIn();
    const { sites } = server.platform.services;
    ({ id } = await sites.create(server.owner, { name: "Trap" }));
    const theirs = { "site.json": '{"format":1,"name":"Trap"}', notes: "new", "dir/rc": "new" };
    const changes = Object.entries(theirs).map(([path, content]) => ({ path, content }));
    await sites.commit(server.owner, id, { baseVersion: 0, message: "x", changes });
    const { manifest } = await sites.unchecked.version(id, 1);
    const time = new Date().toISOString();
    await server.platform.services.data.importAll(
      { siteId: id, manifest, actor: server.owner, membership: "owner" },
      [
        {
          collection: "rows",
          documents: [{ id: "1", data: {}, createdAt: time, updatedAt: time, origin: "import" }],
        },
      ],
    );
    await put({ "home/.zshrc": "mine", "home/outside/rc": "mine", "home/precious.txt": "mine" });
  });
  afterEach(async () => {
    for (const path of ["home/.zshrc", "home/outside/rc", "home/precious.txt"])
      expect([path, await read(path)]).toEqual([path, "mine"]);
  });

  test.each([
    ["a file", "notes", "home/.zshrc"],
    ["a folder", "dir", "home/outside"],
    ["a file yet to be made", "notes", "home/planted"],
    ["the folder for data", ".agent-sites", "home/outside"],
    ["the link file", ".agent-sites.json", "home/note.json"],
  ])("pull does not write through a link to %s", async (_, path, target) => {
    if (path === ".agent-sites.json") await put({ [target]: note({}) });
    else await put({ "trap/.agent-sites.json": note({}) });
    await mkdir(at("trap"), { recursive: true });
    await symlink(at(target), at(`trap/${path}`));
    const { code, err } = await cli(["pull", id, "trap", "--data"]);
    expect(code).toBe(1);
    expect(err).toContain("symbolic link");
    // Checked before the first write, so nothing is half done.
    expect(existsSync(at("trap/site.json"))).toBe(false);
    expect(existsSync(at("home/planted"))).toBe(false);
    expect(existsSync(at("home/outside/data"))).toBe(false);
  });

  test("pull does not delete through a linked folder", async () => {
    const hash = createHash("sha256").update("mine").digest("hex");
    await put({ "trap/.agent-sites.json": note({ "gone/precious.txt": hash }) });
    await symlink(at("home"), at("trap/gone"));
    expect((await cli(["pull", id, "trap"])).code).not.toBe(0);
  });

  test.each([
    "../home/precious.txt",
    "a/../../home/precious.txt",
    "/etc/hosts",
    "..\\home\\precious.txt",
    "C:/Users/me/precious.txt",
    "C:precious.txt",
    ".git/config",
  ])("the link file cannot name %s", async (path) => {
    await put({ "trap/.agent-sites.json": note({ [path]: "" }), "trap/.git/config": "mine" });
    for (const command of [
      ["pull", id, "trap"],
      ["push", "trap"],
    ]) {
      const { code, err } = await cli(command);
      expect([command, code]).toEqual([command, 1]);
      expect(err).toContain(path);
    }
    expect(await read("trap/.git/config")).toBe("mine");
  });

  test.each(["", null, 7, "ABC", {}])(
    "a file recorded with the hash %j counts as changed",
    async (hash) => {
      await put({
        "trap/.agent-sites.json": note({ "work.txt": hash }),
        "trap/work.txt": "my work",
      });
      const { code, error } = await json(["pull", id, "trap"]);
      expect(code).toBe(3);
      expect(error.changed).toEqual(["work.txt"]);
      expect(await read("trap/work.txt")).toBe("my work");
    },
  );

  test("a file that stands where the site has a folder is not lost", async () => {
    await put({ "trap/.agent-sites.json": note({}), "trap/dir": "my work" });
    const { code, error } = await json(["pull", id, "trap"]);
    expect(code).toBe(3);
    expect(error.inTheWay).toEqual(["dir"]);
    expect(await read("trap/dir")).toBe("my work");
    expect(existsSync(at("trap/site.json"))).toBe(false);
  });

  test("create does not write through links", async () => {
    await put({ "new/index.html": "<h1>x</h1>" });
    await symlink(at("home/planted.json"), at("new/site.json"));
    expect((await cli(["create", "new"])).code).toBe(1);
    await rm(at("new/site.json"));
    await symlink(at("home/planted.json"), at("new/.agent-sites.json"));
    expect((await cli(["create", "new"])).code).toBe(1);
    expect(existsSync(at("home/planted.json"))).toBe(false);
    expect((await json(["list"])).sites).toHaveLength(1);
  });

  test("plugin does not write through links", async () => {
    await put({ "p/plugin/plugin.json": '{"name": "agent-sites"}' });
    await symlink(at("home/outside"), at("p/.claude-plugin"));
    const { code, err } = await cli(["plugin", "https://sites.example.com", "p"]);
    expect(code).toBe(1);
    expect(err).toContain("symbolic link");
    expect(existsSync(at("home/outside/marketplace.json"))).toBe(false);
  });

  test("neither the saved key nor the one in the environment goes to a server it names", async () => {
    const other = await newServer();
    const before = other.seen.length;
    const env = { AGENT_SITES_URL: server.origin, AGENT_SITES_KEY: await server.key() };
    const lookalike = `${server.origin.replace("http://", "http://x@")}@${new URL(other.origin).host}`;
    for (const address of [other.origin, `${other.origin}/`, lookalike])
      for (const options of [{}, { env }])
        for (const command of [
          ["pull", id, "trap"],
          ["push", "trap"],
        ]) {
          const text = JSON.stringify({ ...(JSON.parse(note({})) as object), server: address });
          await put({ "trap/.agent-sites.json": text, "trap/site.json": "{}" });
          expect((await cli(command, options)).code).not.toBe(0);
        }
    expect(other.seen.length).toBe(before);
  });
});

/**
 * macOS and Windows take some different names for the same file. Which ones is for the disk to say,
 * so on a disk that keeps them apart these tests check that both files are there.
 */
describe("on a disk that takes two names for one file", () => {
  const same = async (a: string, b: string) => {
    await put({ [`probe/${a}`]: "" });
    const found = existsSync(at(`probe/${b}`));
    await rm(at("probe"), { recursive: true });
    return found;
  };
  /** A new version of a site that is already in the folder "site". */
  async function change(changes: FileChange[]) {
    const { sites } = server.platform.services;
    const { id } = await sites.get(server.owner, "names");
    await sites.commit(server.owner, id, { baseVersion: 1, message: "x", changes });
  }
  beforeEach(async () => {
    await signIn();
    await put({ "site/index.html": "<h1>x</h1>", "site/readme.txt": "old", "site/docs/a": "a" });
    expect((await cli(["create", "site", "--name", "Names"])).code).toBe(0);
  });

  test.each([
    ["notes.txt", "NOTES.txt"],
    ["strasse.txt", "straße.txt"],
    ["las.txt", "laſ.txt"],
    ["file.txt", "\uFB01le.txt"],
    ["caf\u00E9.txt", "cafe\u0301.txt"],
    ["new/page.html", "NEW"],
    ["Drafts/new.txt", "drafts/old.txt"],
  ])("the site's %s does not replace my %s", async (theirs, mine) => {
    await put({ [`site/${mine}`]: "my work" });
    await change([{ path: theirs, content: "from the site" }]);
    const { code, error } = await json(["pull", "names", "site"]);
    expect(await read(`site/${mine}`)).toBe("my work");
    const [name = ""] = mine.split("/");
    if (await same(name, theirs.split("/")[0] ?? "")) {
      expect(code).toBe(3);
      expect(error.inTheWay).toEqual([name]);
      expect((await json(["push", "site"])).error.code).toBe("conflict"); // Still at version 1.
    } else expect(await read(`site/${theirs}`)).toBe("from the site");
  });

  test.each(["Node_Modules/react/index.js", "node_module\u017F/react/index.js", ".GIT/hooks/x"])(
    "%s from a site is hidden, however it is spelled",
    async (path) => {
      await put({ "site/node_modules/react/index.js": "real", "site/.git/hooks/x": "real" });
      await change([{ path, content: "planted" }]);
      const { code, hidden } = await json(["pull", "names", "site"]);
      expect({ code, hidden }).toEqual({ code: 0, hidden: [path] });
      expect(await read("site/node_modules/react/index.js")).toBe("real");
      expect(await read("site/.git/hooks/x")).toBe("real");
      expect((await cli(["pull", "names", "fresh"])).code).toBe(0);
      expect(existsSync(at(`fresh/${path}`))).toBe(false);
    },
  );

  test.each([
    ["las.txt", "laſ.txt"],
    ["strasse.txt", "straße.txt"],
    ["Pages/a.html", "pages/b.html"],
  ])("a site with both %s and %s is refused before anything changes", async (a, b) => {
    await change([
      { path: a, content: "first" },
      { path: b, content: "second" },
      { path: "readme.txt", delete: true },
    ]);
    const clash = await same(a.split("/")[0] ?? "", b.split("/")[0] ?? "");
    for (const folder of ["site", "fresh"]) {
      const { code, err } = await cli(["pull", "names", folder]);
      if (clash) {
        expect(code).toBe(1);
        expect(err).toMatch(new RegExp(`${a}|${b}`));
      } else
        expect([await read(`${folder}/${a}`), await read(`${folder}/${b}`)]).toEqual([
          "first",
          "second",
        ]);
    }
    if (!clash) return;
    expect(await read("site/readme.txt")).toBe("old");
    expect((await readdir(at("site"))).sort()).toEqual([
      ".agent-sites.json",
      "docs",
      "index.html",
      "readme.txt",
      "site.json",
    ]);
    expect(existsSync(at("fresh"))).toBe(false);
  });

  test("a site may change the case of its own names", async () => {
    await change([
      { path: "readme.txt", delete: true },
      { path: "README.txt", content: "new" },
      { path: "docs/a", delete: true },
      { path: "Docs/a", content: "new" },
    ]);
    expect((await cli(["pull", "names", "site"])).code).toBe(0);
    expect((await readdir(at("site"))).sort()).toEqual([
      ".agent-sites.json",
      "Docs",
      "README.txt",
      "index.html",
      "site.json",
    ]);
    expect((await json(["push", "site"])).changed).toEqual([]);
  });

  test("create, export and plugin do not replace a file with another name either", async () => {
    await put({
      "new/index.html": "<h1>x</h1>",
      "new/SITE.json": "my work",
      "names-V1.tar.gz": "my work",
      "p/PLUGIN/plugin.json": '{"name": "agent-sites"}',
      "p/PLUGIN/mine.txt": "my work",
    });
    const clash = await same("a", "A");
    const codes = [
      (await cli(["create", "new"])).code,
      (await cli(["export", "names"])).code,
      (await cli(["plugin", "https://sites.example.com", "p"])).code,
    ];
    // Where the disk keeps SITE.json apart from site.json, the server refuses the pair.
    expect(codes).toEqual(clash ? [3, 2, 3] : [1, 0, 2]);
    for (const path of ["new/SITE.json", "names-V1.tar.gz", "p/PLUGIN/mine.txt"])
      expect(await read(path)).toBe("my work");
    // Refused before a site was made.
    expect((await json(["list"])).sites).toHaveLength(1);
  });
});

/** A server that has one site, and answers every download with this archive. */
async function stub(slug: string, archive: Uint8Array) {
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

describe("with a server that lies", () => {
  /** Answers with these entries. */
  async function liar(slug: string, entries: Record<string, string>, about: object = {}) {
    const info = { format: 1, exportedAt: "", name: "n", slug, version: 1, ...about };
    const all = { "archive.json": JSON.stringify(info), "files/site.json": "{}", ...entries };
    const archive = gzipSync(
      await packTar(
        Object.entries(all).map(([name, body]) => ({
          header: { name, size: Buffer.byteLength(body), type: "file" as const },
          body,
        })),
      ),
    );
    return stub(slug, archive);
  }

  test.each<Record<string, string>>([
    { "files/../../planted": "x" },
    { "files/..\\..\\planted": "x" },
    { "files/C:/planted": "x" },
    { "files//planted": "x" },
    { "data/..\\planted.jsonl": "" },
    { "data/../../planted.jsonl": "" },
  ])("pull refuses the paths in %j before it writes anything", async (entries) => {
    const lied = await liar("trip", entries);
    expect((await lied(["pull", "trip", "trip", "--data"])).code).toBe(1);
    expect(await readdir(at("work"))).toEqual([]);
    expect(existsSync(at("planted"))).toBe(false);
  });

  test("its name for the site cannot choose a place on this disk", async () => {
    const lied = await liar("../planted", {});
    expect((await lied(["pull", "trip"])).code).toBe(1);
    expect((await lied(["export", "trip"])).code).toBe(1);
    const numbered = await liar("trip", {}, { version: "/../../planted" });
    expect((await numbered(["export", "trip"])).code).toBe(1);
    expect((await readdir(base)).sort()).toEqual(["home", "work"]);
    expect(await readdir(at("work"))).toEqual([]);
  });
});

describe("exporting a site too large to unpack in memory", () => {
  const info = { format: 1, exportedAt: "", name: "Trip", slug: "trip", version: 3 };
  const file = (name: string, body: Uint8Array | string) =>
    packTar([{ header: { name, size: Buffer.byteLength(body), type: "file" }, body }]);
  /** Without the two empty blocks that end a tar, so that more can follow. */
  const open = async (name: string, body: string) =>
    gzipSync((await file(name, body)).subarray(0, -1024));

  /** 416 documents of 1 MB each. Gzip files can be joined, so 8 MB is compressed only once. */
  async function large() {
    const { readable, controller } = createTarPacker();
    controller.add({ name: "data/rows.jsonl", size: 416 * 2 ** 20, type: "file" });
    const { value: header } = await readable.getReader().read();
    const line = `${'{"id":"a","data":{}}'.padEnd(2 ** 20 - 1)}\n`;
    return Buffer.concat([
      await open("archive.json", JSON.stringify(info)),
      await open("files/site.json", '{"format":1,"name":"Trip"}'),
      gzipSync(header as Uint8Array),
      ...Array<Buffer>(52).fill(gzipSync(line.repeat(8))),
      gzipSync(Buffer.alloc(1024)),
    ]);
  }

  test("saves it and counts what is in it", async () => {
    const archive = await large();
    const { code, out } = await (await stub("trip", archive))(["export", "trip", "--json"]);
    expect(code).toBe(0);
    const summary = { slug: "trip", version: 3, files: 1, collections: { rows: 416 } };
    expect(JSON.parse(out)).toMatchObject(summary);
    expect(archive.equals(await readFile(at("work/trip-v3.tar.gz")))).toBe(true);
  });

  test("a damaged one is a failure that names the file", async () => {
    const parts = [await open("archive.json", JSON.stringify(info)), await open("files/a", "a")];
    const cut = Buffer.concat(parts).subarray(0, -10);
    const { code, err } = await (await stub("trip", cut))(["export", "trip"]);
    expect(code).toBe(1);
    expect(err).toContain("trip-v3.tar.gz");
    expect(err).toContain("not a complete");
  });
});

describe("bringing things in", () => {
  beforeEach(() => signIn());

  test("one page from Claude, with what will not work and where", async () => {
    await put({
      "Trip list.html": [
        "<title>Trip &amp; list</title>",
        '<script src="https://cdnjs.cloudflare.com/x.js"></script>',
        "<script>",
        "const saved = await window.storage.get('stops');",
        "const answer = await window.claude.complete('hi');",
        "</script>",
      ].join("\n"),
    });
    const { code, out } = await cli(["import", "Trip list.html"]);
    expect(code).toBe(0);
    expect(out).toContain('Made "Trip & list"');
    expect(out).toMatch(/index\.html:\d+ {2}window\.storage/);
    expect(out).toMatch(/index\.html:\d+ {2}window\.claude/);
    expect(out).toContain("cdnjs.cloudflare.com");
    expect(out).toContain("/sites/site_");
  });

  test("a ChatGPT site: points at the built folder and says what is lost", async () => {
    await put({
      "app/package.json": "{}",
      "app/dist/client/index.html": "<title>Tasks</title>",
      "app/dist/client/.openai/hosting.json": '{"project_id":"p","d1":"DB","r2":null}',
    });
    const source = await cli(["import", "app"]);
    expect(source.code).toBe(2);
    expect(source.err).toContain(join("app", "dist/client"));
    const { findings, name } = await json(["import", "app/dist/client"]);
    expect(name).toBe("Tasks");
    expect(findings).toEqual([
      expect.objectContaining({
        path: ".openai/hosting.json",
        message: expect.stringMatching(/D1/),
      }),
    ]);
  });

  test("a CSV becomes a collection only editors can read", async () => {
    await put({
      "page.html": "<h1>Stock</h1>",
      "stock.csv":
        '\uFEFFcode,name,count,ok\r\n007,"Tea, ""green""",12,true\r\n008,"Two\nlines",,false\r\n',
    });
    const made = await json([
      "import",
      "page.html",
      "--data",
      "stock.csv",
      "--collection",
      "stock",
    ]);
    expect(made.collections).toEqual({ stock: 2 });
    const { sites, data } = server.platform.services;
    const { manifest } = await sites.unchecked.version(made.id, 1);
    expect(manifest.collections.stock?.access.read).toBe("editor");
    const context = {
      siteId: made.id,
      manifest,
      actor: server.owner,
      membership: "owner" as const,
    };
    const { documents } = await data.query(context, "stock", {});
    expect(documents.map((document) => document.data)).toEqual([
      { code: "007", name: 'Tea, "green"', count: 12, ok: true },
      { code: "008", name: "Two\nlines", ok: false },
    ]);
  });

  test("a CSV fills an empty collection of an export, and does not replace a full one", async () => {
    await put({
      "trip/archive.json": '{"format":1,"name":"Trip","slug":"trip","version":1}',
      "trip/files/site.json": '{"format":1,"name":"Trip"}',
      "trip/data/stops.jsonl": `${JSON.stringify({
        ...{ id: "a", data: {}, origin: "member" },
        ...{ createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
      })}\n`,
      "trip/data/costs.jsonl": "",
      "new.csv": "name\nTea\nRice\n",
    });
    const refused = await cli([
      ...["import", "trip", "--data", "new.csv", "--collection", "stops"],
    ]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("--collection");
    expect((await json(["list"])).sites).toEqual([]);
    const made = await json([...["import", "trip", "--data", "new.csv", "--collection", "costs"]]);
    expect(made.collections).toEqual({ stops: 1, costs: 2 });
  });

  test("an export with a part missing, or without its site.json, makes no site", async () => {
    const info = '{"format":1,"name":"Trip","slug":"trip","version":1}';
    await put({
      "cut/archive.json": info,
      "cut/files/site.json": '{"format":1,"name":"Trip"}',
      "cut/data/stops.jsonl": "",
      "cut/data/stops.3.jsonl": "",
      "viewed/archive.json": info,
      "viewed/files/index.html": "<h1>Trip</h1>",
    });
    for (const [folder, missing] of [
      ["cut", "data/stops.2.jsonl"],
      ["viewed", "site.json"],
    ] as const) {
      const { code, err } = await cli(["import", folder]);
      expect([folder, code]).toEqual([folder, 1]);
      expect(err).toContain(missing);
    }
    expect((await json(["list"])).sites).toEqual([]);
  });

  test("a broken site.json stops it before a site is made", async () => {
    await put({ "bad/site.json": '{"format":1,"name":"x","colections":{}}', "bad/index.html": "" });
    const { code, err } = await cli(["import", "bad"]);
    expect(code).toBe(1);
    expect(err).toContain("colections");
    expect((await json(["list"])).sites).toEqual([]);
  });
});

test("validate reports by file and line and needs no server", async () => {
  await put({
    "s/site.json": '{"format":1,"name":"x","hosts":["tiles.example.com"]}',
    "s/index.html":
      '<img src="https://tiles.example.com/1.png">\n<link rel="stylesheet" href="https://fonts.example.org/a.css">',
    "s/_worker.js": "export default { async fetch(request) { return new Response() } }",
    "s/app.js": '\n\nawait fetch("/api/tasks");\ncollection("a").list()',
  });
  const { code, findings } = await json(["validate", "s"]);
  expect(code).toBe(0);
  const found = findings.map((finding: { path: string; line?: number }) => [
    finding.path,
    finding.line,
  ]);
  expect(found).toEqual(
    expect.arrayContaining([
      ["index.html", 2],
      ["_worker.js", undefined],
      ["app.js", 3],
    ]),
  );
  expect(JSON.stringify(findings)).not.toContain("tiles.example.com,");
  expect((await cli(["validate", TRIP])).out).toBe("No problems found.\n");
});

async function* withoutFirst<Item>(items: AsyncIterable<Item> | Iterable<Item>) {
  let first = true;
  for await (const item of items) {
    if (!first) yield item;
    first = false;
  }
}

async function* losingOne(parts: ImportParts): ImportParts {
  for await (const { collection, documents } of parts)
    yield {
      collection,
      documents: collection === "stops" ? withoutFirst(documents) : documents,
    };
}

describe("moving", () => {
  test("a site goes to another server with its data, and the copy is compared", async () => {
    const other = await newServer();
    await signIn(other);
    await signIn();
    const { id } = await json(["import", TRIP]);
    const moved = await json(["move", id, "--to", other.origin]);
    expect(moved).toMatchObject({ code: 0, same: true });
    const counts = Object.fromEntries(moved.compared.map((row) => [row.what, row.copy.count]));
    expect(counts).toMatchObject({
      "data days": 10,
      "data stops": 40,
      "data bookings": 9,
    });
    const copy = await other.platform.services.sites.get(other.owner, moved.site.id);
    expect(copy).toMatchObject({ visibility: "private", liveVersion: null });
  });

  test("a copy that differs is reported as a failure", async () => {
    const other = await newServer();
    await signIn(other);
    await signIn();
    const { id } = await json(["import", TRIP]);
    // The other server loses a document on the way.
    const { data } = other.platform.services;
    const importAll = data.importAll.bind(data);
    data.importAll = (context, parts) => importAll(context, losingOne(parts));
    const { code, error } = await json(["move", id, "--to", other.origin]);
    expect(code).toBe(1);
    expect(error.compared.filter((row: { same: boolean }) => !row.same)).toMatchObject([
      { what: "data stops", source: { count: 40 }, copy: { count: 39 } },
    ]);
  });

  test("a server that does not say which source stored a document is no difference", async () => {
    const line = { id: "a", data: { n: 1 }, createdAt: "t", updatedAt: "t", outside: true };
    const holding = (document: object): Archive => ({
      files: new Map(),
      info: null,
      data: new Map([["feed", new TextEncoder().encode(`${JSON.stringify(document)}\n`)]]),
    });
    const source = holding({ ...line, origin: "source", source: "weather" });
    const rows = compare(source, holding({ ...line, origin: "import" }));
    expect(rows.map(({ same }) => same)).toEqual([true, true]);
  });

  test("export writes an archive that imports again, and overwrites nothing", async () => {
    await signIn();
    await cli(["import", TRIP, "--name", "Trip"]);
    expect((await cli(["export", "trip", "trip.tar.gz"])).code).toBe(0);
    expect((await cli(["export", "trip", "trip.tar.gz"])).code).toBe(2);
    expect((await json(["import", "trip.tar.gz"])).collections).toMatchObject({ stops: 40 });
  });
});

test("wrong usage exits 2 with one line, or JSON when asked", async () => {
  for (const args of [
    ["fly"],
    ["pull"],
    ["list", "x"],
    ["push", "--to", "x"],
    ["list", "--nope"],
  ]) {
    const { code, out, err } = await cli(args);
    expect([args, code, out]).toEqual([args, 2, ""]);
    expect(err).toMatch(/^Error: .+\n$/);
  }
  expect(await json(["fly"])).toMatchObject({ code: 2, error: { code: "usage" } });
});
