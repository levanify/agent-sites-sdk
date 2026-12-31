import { describe, expect, test, vi } from "vitest";
import type { AgentActor, UserActor } from "../src/contracts.ts";
import { sql } from "../src/db/sql.ts";
import { all, createTransfer, type TransferService } from "./promises.ts";
import { acme, agentOf, ann, bob, eve, manifest, member, setup, start } from "./sites-support.ts";
import { document, entry, tgz, tokenOf, unpack, withUpload } from "./transfer-support.ts";

describe("upload links", () => {
  test("a link is stored hashed, works once and lasts 15 minutes", async () => {
    const { ports, transfer, site, later } = await withUpload();
    const input = { baseVersion: 1, mode: "merge", message: "up" } as const;
    const token = tokenOf(await transfer.createUpload(agentOf(ann), site.id, input));
    const rows = await all(ports.control, sql`SELECT * FROM transfers`);
    expect(JSON.stringify(rows)).not.toContain(token);

    const archive = await tgz(entry("new.txt"));
    const body = async () => archive;
    // Both have been let in before the first has sent its last byte.
    let waiting = 0;
    const { promise, resolve } = Promise.withResolvers<void>();
    const slowBody = async () => {
      if (++waiting === 2) resolve();
      await promise;
      return archive;
    };
    const both = await Promise.allSettled([
      transfer.receiveUpload(token, slowBody),
      transfer.receiveUpload(token, slowBody),
    ]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = both.find((result) => result.status === "rejected")?.reason;
    expect(lost).toMatchObject({ code: "not_found", message: expect.stringContaining("used") });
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
    const { people, transfer, site, share } = await withUpload();
    const input = { baseVersion: 1, mode: "merge", message: "" } as const;
    const upload = (actor: Parameters<TransferService["createUpload"]>[0]) =>
      transfer.createUpload(actor, site.id, input);
    await share(site.id, bob, "editor");
    const up = tokenOf(await upload(agentOf(bob)));
    const down = tokenOf(
      await transfer.createDownload(agentOf(bob), site.id, { includeData: true }),
    );
    await share(site.id, bob, "viewer");
    await expect(transfer.receiveUpload(up, () => tgz(entry("a.txt")))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(transfer.sendDownload(down)).rejects.toMatchObject({ code: "not_found" });
    await expect(transfer.receiveUpload(down, () => tgz(entry("a.txt")))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(upload(eve)).rejects.toMatchObject({ code: "not_found" });
    // The link knows who made it, and asks what they may do now.
    await share(site.id, bob, "editor");
    const again = tokenOf(await upload(bob));
    people.leave(bob.userId, acme);
    await expect(transfer.receiveUpload(again, () => tgz(entry("a.txt")))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(upload(agentOf(ann, { scopes: ["read"] }))).rejects.toMatchObject({
      code: "forbidden",
    });
  });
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

  test("an agent's link gives what the agent may read, and not what its person may", async () => {
    const { sites, transfer, site, share } = await withUpload();
    await sites.publish(ann, site.id, 1);
    await share(site.id, bob, "viewer");
    await sites.share(ann, site.id, { principal: `person:${bob.userId}`, role: "editor" });
    const agent = agentOf(bob);
    expect(await sites.get(agent, site.id)).toMatchObject({ role: "viewer" });
    expect(await sites.get(bob, site.id)).toMatchObject({ role: "editor" });

    const read = async (actor: AgentActor | UserActor) => {
      const link = await transfer.createDownload(actor, site.id, { includeData: false });
      return [...(await unpack(await transfer.sendDownload(tokenOf(link)))).keys()];
    };
    expect(await read(bob)).toContain("files/site.json");
    expect(await read(agent)).toEqual(["archive.json", "files/index.html"]);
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
      "stops",
      [
        document("a", { title: "Line\nbreak \u2028 日本", n: 1.5, nested: { ok: [null, true] } }),
        { ...document("b", {}), outside: false },
        { ...document("c", {}), outside: true },
        ...Array.from({ length: 120 }, (_, i) => document(`c${i}`, { i })),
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
      shares: [{ principal: member(bob), role: "owner" }],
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
    await data.importAll({ siteId: site.id, ...owner }, "stops", large);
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

  test("an export is never refused for its size; importing it says which part is too large", async () => {
    const { context, sites } = await setup();
    const transfer = createTransfer(context);
    const site = await sites.create(ann, { name: "Trip" });
    await sites.commit(ann, site.id, {
      baseVersion: 0,
      message: "",
      changes: [{ path: "site.json", content: manifest({ collections: { stops: {} } }) }],
    });
    const text = "x".repeat(250_000);
    context.services.data.exportAll = async function* () {
      for (let i = 0; i < 220; i++) yield document(`d${i}`, { text });
    };
    const link = await transfer.createDownload(ann, site.id, { includeData: true });
    const archive = await (await transfer.sendDownload(tokenOf(link))).arrayBuffer();
    await expect(transfer.importSite(ann, new Uint8Array(archive), {})).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/^The documents in data\/ are 5\d{7} bytes unpacked/),
    });
    expect(await sites.list(ann)).toHaveLength(1);
  }, 60_000);

  test("a failed data import leaves the site in the trash and says so", async () => {
    const { context, sites } = await setup();
    const transfer = createTransfer(context);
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
      transfer.importSite(agentOf(ann, { scopes: ["read"] }), await tgz(info, site), {}),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect([...(await sites.list(ann)), ...(await sites.listTrash(ann))]).toEqual([]);
  });
});
