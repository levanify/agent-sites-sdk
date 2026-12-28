import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { LIMITS } from "@agent-sites/format";
import { packTar, type TarEntry, unpackTar } from "modern-tar";
import { describe, expect, test, vi } from "vitest";
import type { TransferService } from "../src/contracts.ts";
import { all, sql } from "../src/db/sql.ts";
import { hashBytes } from "../src/ids.ts";
import { agentOf, ann, bob, eve, manifest, setup, start } from "./sites-support.ts";

const tokenOf = ({ url }: { url: string }) => {
  expect(url).toMatch(/^http:\/\/localhost:8787\/transfer\//);
  return url.split("/").at(-1) as string;
};
const entry = (name: string, body = "x"): TarEntry => ({
  header: { name, size: new TextEncoder().encode(body).length, type: "file" },
  body,
});
const tgz = async (...entries: TarEntry[]) => new Uint8Array(gzipSync(await packTar(entries)));

/** Every entry by path, and the order they came in. */
async function unpack(response: Response) {
  const entries = await unpackTar(gunzipSync(await response.arrayBuffer()), { strict: true });
  return new Map(entries.map(({ header, data }) => [header.name, new TextDecoder().decode(data)]));
}

const document = (id: string, data: object) => ({
  id,
  data: data as Record<string, unknown>,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-02-01T00:00:00.000Z",
  origin: "visitor" as const,
});

async function withUpload(mode: "merge" | "replace" = "replace") {
  const world = await setup();
  const site = await world.newSite();
  const upload = async (body: Uint8Array) => {
    const { draftVersion } = await world.sites.get(ann, site.id);
    const input = { baseVersion: draftVersion, mode, message: "up" };
    const link = await world.transfer.createUpload(agentOf(ann), site.id, input);
    return world.transfer.receiveUpload(tokenOf(link), async () => body);
  };
  return { ...world, site, upload };
}

describe("upload links", () => {
  test("a link is stored hashed, works once and lasts 15 minutes", async () => {
    const { ports, transfer, site, later } = await withUpload();
    const input = { baseVersion: 1, mode: "merge", message: "up" } as const;
    const token = tokenOf(await transfer.createUpload(agentOf(ann), site.id, input));
    const rows = await all(ports.control, sql`SELECT * FROM transfers`);
    expect(JSON.stringify(rows)).not.toContain(token);

    const archive = await tgz(entry("new.txt"));
    const body = async () => archive;
    const both = await Promise.allSettled([
      transfer.receiveUpload(token, body),
      transfer.receiveUpload(token, body),
    ]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const version = both.find((result) => result.status === "fulfilled")?.value;
    expect(Object.keys(version?.files ?? {}).sort()).toEqual([
      "index.html",
      "new.txt",
      "site.json",
    ]);
    expect(version).toMatchObject({ number: 2, message: "up", by: { label: "ann via Codex" } });

    const late = tokenOf(
      await transfer.createUpload(agentOf(ann), site.id, { ...input, baseVersion: 2 }),
    );
    later(15);
    const strangerBody = vi.fn(body);
    for (const bad of [late, token, "upload_guess"])
      await expect(transfer.receiveUpload(bad, strangerBody)).rejects.toMatchObject({
        code: "not_found",
      });
    expect(strangerBody).not.toHaveBeenCalled();
  });

  test("a stale base names the current version, when the link is made and when it is used", async () => {
    const { sites, transfer, site } = await withUpload();
    const input = { baseVersion: 1, mode: "merge", message: "" } as const;
    const token = tokenOf(await transfer.createUpload(ann, site.id, input));
    await sites.commit(ann, site.id, {
      baseVersion: 1,
      changes: [{ path: "b.txt", content: "b" }],
      message: "",
    });
    const conflict = { code: "conflict", details: { currentVersion: 2 } };
    await expect(transfer.receiveUpload(token, () => tgz(entry("a.txt")))).rejects.toMatchObject(
      conflict,
    );
    await expect(transfer.createUpload(ann, site.id, input)).rejects.toMatchObject(conflict);
  });

  test("losing access, or never having it, makes links useless", async () => {
    const { sites, transfer, site, share } = await withUpload();
    const input = { baseVersion: 1, mode: "merge", message: "" } as const;
    const upload = (actor: Parameters<TransferService["createUpload"]>[0]) =>
      transfer.createUpload(actor, site.id, input);
    await share(site.id, bob, "editor");
    const up = tokenOf(await upload(agentOf(bob)));
    const down = tokenOf(
      await transfer.createDownload(agentOf(bob), site.id, { includeData: true }),
    );
    await sites.setMember(ann, site.id, bob.userId, "viewer");
    await expect(transfer.receiveUpload(up, () => tgz(entry("a.txt")))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(transfer.sendDownload(down)).rejects.toMatchObject({ code: "not_found" });
    await expect(transfer.receiveUpload(down, () => tgz(entry("a.txt")))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(upload(eve)).rejects.toMatchObject({ code: "not_found" });
    await expect(upload(agentOf(ann, { scopes: ["read"] }))).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("reading archives", () => {
  test("a real tar of a folder, with a top folder, ./ or neither, minus the junk", async () => {
    const { upload } = await withUpload();
    const root = mkdtempSync(join(tmpdir(), "agent-sites-"));
    try {
      const long = `${"đ".repeat(60)}/${"f".repeat(120)}.txt`;
      const files = {
        "site.json": manifest(),
        "index.html": "<p>hi</p>",
        [long]: "long",
        "empty.txt": "",
        ".DS_Store": "junk",
        "._index.html": "junk",
        "node_modules/a/index.js": "junk",
        ".git/config": "junk",
      };
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(root, "trip", path, ".."), { recursive: true });
        writeFileSync(join(root, "trip", path), content);
      }
      symlinkSync("../a/index.js", join(root, "trip/node_modules/link"));
      const expected = ["empty.txt", "index.html", "site.json", long].sort();
      for (const args of [
        ["-C", root, "trip"],
        ["-C", join(root, "trip"), "."],
        ["-C", root, "./trip"],
      ]) {
        const version = await upload(execFileSync("tar", ["czf", "-", ...args]));
        // Disks may store accents either way.
        expect(
          Object.keys(version.files)
            .map((path) => path.normalize("NFC"))
            .sort(),
        ).toEqual(expected);
      }
      symlinkSync("/etc/passwd", join(root, "trip/passwd"));
      await expect(
        upload(execFileSync("tar", ["czf", "-", "-C", root, "trip"])),
      ).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("symlink") });
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  test("zeros after the end, which macOS tar writes to a pipe, are fine; anything else is not", async () => {
    const { upload } = await withUpload();
    const good = await tgz(entry("site.json", manifest()), entry("a", "y".repeat(100_000)));
    const padded = new Uint8Array(good.length + 5_000);
    padded.set(good);
    expect(Object.keys((await upload(padded)).files)).toEqual(["site.json", "a"]);
    padded[good.length + 10] = 1;
    await expect(upload(padded)).rejects.toMatchObject({ code: "invalid" });
  });

  test("merging one folder of assets keeps its name", async () => {
    const { upload } = await withUpload("merge");
    const { files } = await upload(await tgz(entry("assets/a.css"), entry("assets/b.css")));
    expect(Object.keys(files)).toContain("assets/a.css");
  });

  test("refuses links, devices and paths that climb out", async () => {
    const { sites, upload, site } = await withUpload();
    const base = entry("site.json", manifest());
    const special = (type: "link" | "symlink" | "character-device" | "fifo"): TarEntry => ({
      header: { name: "x", size: 0, type, linkname: "site.json" },
    });
    for (const bad of [
      special("link"),
      special("symlink"),
      special("character-device"),
      special("fifo"),
      entry("../x"),
      entry("a/../../x"),
      entry("/etc/x"),
      entry("a\\..\\x"),
    ])
      await expect(upload(await tgz(base, bad))).rejects.toMatchObject({ code: "invalid" });
    await expect(upload(await tgz(entry("../site.json", manifest())))).rejects.toMatchObject({
      code: "invalid",
    });
    expect((await sites.get(ann, site.id)).draftVersion).toBe(1);
  });

  test("refuses a path that is there twice, in a folder and in an export", async () => {
    const { ports, sites, transfer, site, upload } = await withUpload();
    const stored: number[] = [];
    const put = ports.blobs.put;
    ports.blobs.put = async (key, bytes) => {
      stored.push(bytes.length);
      await put(key, bytes);
    };
    const twice = [entry("a.bin", "x".repeat(LIMITS.fileBytes)), entry("./a.bin", "small")];
    const refused = { code: "invalid", message: expect.stringMatching(/a\.bin" .*twice/) };
    await expect(upload(await tgz(entry("site.json", manifest()), ...twice))).rejects.toMatchObject(
      refused,
    );
    const info = { format: 1, name: "Trip", slug: "trip", version: 1 };
    const exported = await tgz(
      entry("archive.json", JSON.stringify(info)),
      entry("files/site.json", manifest()),
      entry("files/a.bin", "large"),
      entry("files/a.bin", "x"),
    );
    await expect(transfer.importSite(ann, exported, {})).rejects.toMatchObject(refused);
    expect(stored).toEqual([]);
    expect((await sites.get(ann, site.id)).draftVersion).toBe(1);
  });

  test("never reads an entry larger than a file may be, nor keeps very long paths", async () => {
    const { transfer, upload } = await withUpload();
    const large = "x".repeat(LIMITS.fileBytes + 1);
    const tooLarge = { code: "limit", message: expect.stringContaining(`${LIMITS.fileBytes}`) };
    const site = [entry("site.json", manifest()), entry("a.bin", large)];
    await expect(upload(await tgz(...site))).rejects.toMatchObject(tooLarge);
    const info = JSON.stringify({ format: 1, name: "Trip", slug: "trip", version: 1 });
    const exported = await tgz(
      entry("archive.json", info),
      entry("files/site.json", manifest({ collections: { c: {} } })),
      entry("data/c.jsonl", large),
    );
    await expect(transfer.importSite(ann, exported, {})).rejects.toMatchObject(tooLarge);
    await expect(upload(await tgz(entry("a".repeat(100_000))))).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/^The archive has a path of 100000 characters/),
    });
  });

  test("refuses broken archives, too many files and decompression bombs", async () => {
    const { upload } = await withUpload();
    const good = await tgz(entry("site.json", manifest()), entry("a", "y".repeat(5_000)));
    for (const bad of [
      new TextEncoder().encode("PK not a tar"),
      good.slice(0, good.length - 40),
      new Uint8Array(gzipSync(gunzipSync(good).subarray(0, 2_000))),
    ])
      await expect(upload(bad)).rejects.toMatchObject({
        code: "invalid",
        message: expect.stringContaining("tar czf"),
      });
    const many = await tgz(...Array.from({ length: 2_100 }, (_, i) => entry(`f${i}`, "")));
    await expect(upload(many)).rejects.toMatchObject({ code: "limit" });
    const large = "0".repeat(LIMITS.siteBytes / 5);
    const six = await tgz(...Array.from({ length: 6 }, (_, i) => entry(`f${i}`, large)));
    await expect(upload(six)).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/^The site's files would be/),
    });
    await expect(upload(new Uint8Array(LIMITS.archiveBytes + 1))).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/bytes compressed/),
    });

    // Far more than fits in the limit once unpacked, in junk that would be skipped.
    const chunk = Buffer.alloc(LIMITS.siteBytes / 2);
    const header = (
      await packTar([{ header: { name: "node_modules/x", size: 0, type: "file" } }])
    ).slice(0, 512);
    header.set(new TextEncoder().encode("77777777777"), 124);
    header.fill(32, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.set(new TextEncoder().encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    const bomb = gzipSync(Buffer.concat([header, chunk, chunk, chunk, chunk, chunk]));
    expect(bomb.length).toBeLessThan(2_000_000);
    await expect(upload(new Uint8Array(bomb))).rejects.toMatchObject({
      code: "limit",
      message: expect.stringContaining("most of it node_modules or .git"),
    });
  }, 60_000);
});

describe("downloads", () => {
  test("viewers get the live version without data or site.json; editors any version", async () => {
    const { sites, transfer, site, share } = await withUpload();
    await share(site.id, bob, "viewer");
    await expect(
      transfer.createDownload(bob, site.id, { includeData: false }),
    ).rejects.toMatchObject({ code: "not_found" });
    await sites.publish(ann, site.id, 1);
    await sites.commit(ann, site.id, {
      baseVersion: 1,
      changes: [{ path: "draft.txt", content: "secret plan" }],
      message: "",
    });
    const get = async (actor: typeof ann, input: { version?: number; includeData: boolean }) =>
      unpack(
        await transfer.sendDownload(tokenOf(await transfer.createDownload(actor, site.id, input))),
      );
    expect([...(await get(bob, { includeData: false })).keys()]).toEqual([
      "archive.json",
      "files/index.html",
    ]);
    expect((await get(ann, { includeData: false })).get("files/draft.txt")).toBe("secret plan");
    await expect(get(bob, { version: 2, includeData: false })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(get(bob, { includeData: true })).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("export and import", () => {
  const collections = { stops: {}, "a-notes": {} };

  test("export, import, export gives the same archive, except for its header", async () => {
    const { context, sites, transfer } = await setup();
    const site = await sites.create(ann, { name: "Đà Nẵng" });
    await sites.commit(ann, site.id, {
      baseVersion: 0,
      message: "",
      changes: [
        ...start,
        { path: "site.json", content: manifest({ collections }) },
        { path: "z/ảnh.bin", content: new Uint8Array([0, 255, 10, 13]) },
        { path: "node_modules/used.js", content: "kept" },
        { path: "empty.txt", content: "" },
        { path: `${"dir/".repeat(40)}${"long".repeat(30)}.txt`, content: "deep" },
      ].slice(1),
    });
    const { manifest: declared } = await sites.unchecked.version(site.id, 1);
    await context.services.data.importAll(
      { siteId: site.id, manifest: declared, actor: ann, membership: "owner" },
      [
        {
          collection: "stops",
          documents: [
            document("a", {
              title: "Line\nbreak \u2028 日本",
              n: 1.5,
              nested: { ok: [null, true] },
            }),
            { ...document("b", {}), outside: false },
            { ...document("c", {}), outside: true },
            ...Array.from({ length: 120 }, (_, i) => document(`c${i}`, { i })),
          ],
        },
      ],
    );
    const download = async (id: string) => {
      const link = await transfer.createDownload(ann, id, { includeData: true });
      const response = await transfer.sendDownload(tokenOf(link));
      return new Uint8Array(await response.arrayBuffer());
    };
    const original = await download(site.id);
    expect(await download(site.id)).toEqual(original);

    const copy = await transfer.importSite(agentOf(bob), original, {});
    expect(copy).toMatchObject({
      name: "Đà Nẵng",
      ownerId: bob.userId,
      visibility: "private",
      draftVersion: 1,
      liveVersion: null,
    });
    const link = await transfer.createDownload(bob, copy.id, { includeData: true });
    const again = await unpack(await transfer.sendDownload(tokenOf(link)));
    const before = await unpack(new Response(original));
    expect([...again.keys()]).toEqual([...before.keys()]);
    expect([...before.keys()].slice(-2)).toEqual(["data/a-notes.jsonl", "data/stops.jsonl"]);
    const contents = (files: Map<string, string>) =>
      [...files].filter(([path]) => path !== "archive.json");
    expect(contents(again)).toEqual(contents(before));
    expect(again.get("data/stops.jsonl")?.split("\n")).toHaveLength(124);
    expect(again.get("data/stops.jsonl")).toMatch(/"id":"b".*"outside":false/);
    expect(again.get("data/stops.jsonl")).toContain('"origin":"import"');
    const files = async (id: string) => ({ ...(await sites.unchecked.version(id, 1)).files });
    expect(await files(copy.id)).toEqual(await files(site.id));
  });

  test("a source still tidies up its own rows after the site has moved", async () => {
    const { context, ports, sites, transfer } = await setup();
    let rows = [{ id: "a" }, { id: "b" }];
    ports.outbound = async () => Response.json(rows);
    const site = await sites.create(ann, { name: "Trip" });
    const source = { url: "https://api.example.com/", into: "stops", mode: "rows", key: "id" };
    await sites.commit(ann, site.id, {
      baseVersion: 0,
      message: "",
      changes: [
        { path: "site.json", content: manifest({ collections, sources: { list: source } }) },
      ],
    });
    expect(await context.services.sources.refresh(ann, site.id, "list")).toMatchObject({
      state: "ok",
    });
    const link = await transfer.createDownload(ann, site.id, { includeData: true });
    const archive = await (await transfer.sendDownload(tokenOf(link))).arrayBuffer();
    const copy = await transfer.importSite(ann, new Uint8Array(archive), {});

    rows = [{ id: "a" }];
    await context.services.sources.refresh(ann, copy.id, "list");
    const version = await sites.readVersion(await sites.get(ann, copy.id));
    const ctx = {
      siteId: copy.id,
      manifest: version.manifest,
      actor: ann,
      membership: "owner" as const,
    };
    const { documents } = await context.services.data.query(ctx, "stops", {});
    expect(documents.map(({ data }) => data)).toEqual([{ id: "a" }]);
  });

  test("documents of a collection that site.json has dropped move too", async () => {
    const { context, sites, transfer } = await setup();
    const { data } = context.services;
    const site = await sites.create(ann, { name: "Trip" });
    const commit = (baseVersion: number, extra: object) =>
      sites.commit(ann, site.id, {
        baseVersion,
        message: "",
        changes: [{ path: "site.json", content: manifest(extra) }],
      });
    const { manifest: declared } = await commit(0, { collections });
    const owner = { actor: ann, membership: "owner" as const };
    await data.write({ siteId: site.id, manifest: declared, ...owner }, [
      { op: "create", collection: "stops", id: "a", data: { title: "Old" } },
    ]);
    await commit(1, {});
    const link = await transfer.createDownload(ann, site.id, { includeData: true });
    const archive = await (await transfer.sendDownload(tokenOf(link))).arrayBuffer();

    const copy = await transfer.importSite(ann, new Uint8Array(archive), {});
    const { manifest: now } = await sites.unchecked.version(copy.id, 1);
    expect(now.collections).toEqual({});
    const ctx = { siteId: copy.id, manifest: now, ...owner };
    expect(await data.stats(ctx)).toEqual([
      { collection: "stops", documents: 1, undeclared: true },
    ]);
    expect((await data.get(ctx, "stops", "a")).data).toEqual({ title: "Old" });
  });

  test("a collection larger than one part comes back whole, in whatever order the parts are", async () => {
    const { context, sites, transfer } = await setup();
    const { data } = context.services;
    const site = await sites.create(ann, { name: "Trip" });
    const { manifest: declared } = await sites.commit(ann, site.id, {
      baseVersion: 0,
      message: "",
      changes: [{ path: "site.json", content: manifest({ collections }) }],
    });
    const owner = { manifest: declared, actor: ann, membership: "owner" as const };
    const large = Array.from({ length: 45 }, (_, i) =>
      document(`d${i + 10}`, { text: `${i + 10}`.repeat(100_000) }),
    );
    await data.importAll({ siteId: site.id, ...owner }, [
      { collection: "stops", documents: large },
    ]);
    const link = await transfer.createDownload(ann, site.id, { includeData: true });
    const entries = await unpack(await transfer.sendDownload(tokenOf(link)));
    const parts = [...entries.keys()].filter((path) => path.startsWith("data/stops"));
    expect(parts).toEqual(["data/stops.jsonl", "data/stops.2.jsonl", "data/stops.3.jsonl"]);

    const shuffled = [...entries].reverse().map(([path, body]) => entry(`copy/${path}`, body));
    const copy = await transfer.importSite(ann, await tgz(...shuffled), {});
    const documents = [];
    for await (const { id, data: fields } of data.exportAll({ siteId: copy.id, ...owner }, "stops"))
      documents.push({ id, data: fields });
    expect(documents).toEqual(large.map(({ id, data: fields }) => ({ id, data: fields })));
  });

  test("55 MB of documents move; an export too large to import still works, and importing it says why", async () => {
    const { context, sites, transfer } = await setup();
    const site = await sites.create(ann, { name: "Trip" });
    await sites.commit(ann, site.id, {
      baseVersion: 0,
      message: "",
      changes: [{ path: "site.json", content: manifest({ collections: { stops: {} } }) }],
    });
    const text = "x".repeat(250_000);
    const exported = async (count: number) => {
      context.services.data.exportAll = async function* () {
        for (let i = 0; i < count; i++) yield document(`d${i}`, { text });
      };
      const link = await transfer.createDownload(ann, site.id, { includeData: true });
      return new Uint8Array(await (await transfer.sendDownload(tokenOf(link))).arrayBuffer());
    };
    const copy = await transfer.importSite(ann, await exported(220), {});
    const { manifest: declared } = await sites.unchecked.version(copy.id, 1);
    const ctx = { siteId: copy.id, manifest: declared, actor: ann, membership: "owner" as const };
    expect(await context.services.data.stats(ctx)).toMatchObject([{ documents: 220 }]);

    await expect(transfer.importSite(ann, await exported(1_050), {})).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/^The documents in data\/ are 26\d{7} bytes unpacked/),
    });
    expect(await sites.list(ann)).toHaveLength(2);
  }, 60_000);

  test("a failed data import leaves the site in the trash and says so", async () => {
    const { context, ports, sites, transfer } = await setup();
    context.services.data.importAll = async () => {
      throw new Error("disk full at row {private text}");
    };
    const archive = await tgz(
      entry("archive.json", JSON.stringify({ format: 1, name: "Trip", slug: "trip", version: 3 })),
      entry("files/site.json", manifest({ collections })),
      entry("data/stops.jsonl", `${JSON.stringify(document("a", {}))}\n`),
    );
    // Without the publish permission, which trashing a site otherwise takes.
    const agent = agentOf(ann, { scopes: ["read", "write"] });
    const error = await transfer.importSite(agent, archive, { name: "Mine" }).catch((e) => e);
    expect(error).toMatchObject({ code: "upstream" });
    expect(error.message).toMatch(/import failed.*"mine" is in the trash/);
    expect(error.message).not.toContain("private text");
    const hash = await hashBytes(new TextEncoder().encode(manifest({ collections })));
    expect(await ports.blobs.get(`${error.details.trashedSiteId}/${hash}`)).toBeNull();
    expect(await sites.list(ann)).toEqual([]);
    expect((await sites.listTrash(ann)).map((site) => site.id)).toEqual([
      error.details.trashedSiteId,
    ]);
  });

  test("a bad archive or a limited connection makes no site at all", async () => {
    const { sites, transfer } = await setup();
    const info = entry(
      "archive.json",
      JSON.stringify({ format: 1, name: "Trip", slug: "trip", version: 3 }),
    );
    const site = entry("files/site.json", manifest({ collections }));
    const refuse = async (archive: Uint8Array, message: RegExp) =>
      expect(transfer.importSite(ann, archive, {})).rejects.toMatchObject({
        code: "invalid",
        message: expect.stringMatching(message),
      });
    await refuse(await tgz(entry("index.html")), /no site.json/);
    await refuse(await tgz(entry("site.json", "{")), /not valid JSON/);
    const line = `${JSON.stringify(document("a", {}))}\n`;
    await refuse(
      await tgz(info, site, entry("data/stops.jsonl", `${line}{"id":1}\n`)),
      /stops.jsonl line 2/,
    );
    await refuse(await tgz(info, site, entry("data/.jsonl", line)), /not a file of any/);
    await refuse(await tgz(info, site, entry("data/x~y.jsonl", line)), /not a file of any/);
    await refuse(await tgz(info, site, entry("data/stops.2.jsonl", line)), /is missing/);
    await refuse(await tgz(entry("archive.json", '{"format":2}'), site), /format 1/);
    await expect(
      transfer.importSite(agentOf(ann, { siteIds: ["site_x"] }), await tgz(info, site), {}),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect([...(await sites.list(ann)), ...(await sites.listTrash(ann))]).toEqual([]);
  });
});
