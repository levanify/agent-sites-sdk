/** What a folder, a disk or a server could do to the files of the person who runs the CLI. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { packTar } from "modern-tar";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { FileChange } from "../../core/src/contracts.ts";
import { at, base, cli, json, newServer, put, read, server, signIn, stub } from "./cli-support.ts";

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
      "rows",
      [{ id: "1", data: {}, createdAt: time, updatedAt: time, origin: "import" }],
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
    const env = { AGENT_SITES_URL: server.origin, AGENT_SITES_KEY: server.key() };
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
