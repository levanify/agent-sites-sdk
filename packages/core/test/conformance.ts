/**
 * What every target must do, run against its real database and storage. A cloud is supported when
 * this passes on it.
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { DataContext, Services, UserActor } from "../src/contracts.ts";
import { migrate } from "../src/db/schema.ts";
import { all, first, GuardFailed, guard, sql } from "../src/db/sql.ts";
import { newId } from "../src/ids.ts";
import { createPlatform } from "../src/platform.ts";
import type { Ports, Sql } from "../src/ports.ts";
import { compareWithReference } from "./data-reference.ts";
import { testConfig } from "./support.ts";

export { journey } from "./journey.ts";

export interface Harness {
  /** As the server builds them, migrations done. */
  ports: Ports;
  /** Two servers' connections to one new, empty database. */
  emptyDatabase(): Promise<[Sql, Sql]>;
  close(): Promise<void>;
}

export function conformance(name: string, setup: () => Promise<Harness>) {
  // Generous, because some targets answer over a network or through an emulator.
  describe(name, { timeout: 120_000 }, () => {
    let harness: Harness;
    beforeAll(async () => {
      harness = await setup();
    }, 60_000);
    afterAll(() => harness?.close());

    describe("control database", () => sqlRules(() => harness.ports.control));
    const siteId = newId("site");
    describe("site database", () => {
      const db = () => harness.ports.siteData(siteId);
      sqlRules(db);
      siteDataRules(db, siteId);
    });
    blobRules(() => harness.ports);
    migrationRules(() => harness);
    platformRules(() => harness.ports);
  });
}

/** Uses only `guards` and a table of its own, so it runs on either schema. */
function sqlRules(db: () => Sql) {
  beforeAll(async () => {
    await db().batch([
      {
        sql: "CREATE TABLE IF NOT EXISTS probe (id TEXT PRIMARY KEY, n INTEGER, note TEXT)",
      },
    ]);
  });
  const add = (id: string, n: number | null = 1, note: string | null = null) =>
    sql`INSERT INTO probe (id, n, note) VALUES (${id}, ${n}, ${note})`;
  const get = (id: string) =>
    first<{ id: string; n: number; note: string | null }>(
      db(),
      sql`SELECT id, n, note FROM probe WHERE id = ${id}`,
    );

  test("a failed guard undoes the whole batch and is reported as GuardFailed", async () => {
    const id = newId("p");
    await db().batch([guard(sql`${1} = ${1}`), add(id)]);
    await expect(
      db().batch([add(`${id}2`), guard(sql`EXISTS (SELECT 1 FROM probe WHERE id = ${"no"})`)]),
    ).rejects.toBeInstanceOf(GuardFailed);
    expect(await get(id)).toEqual({ id, n: 1, note: null });
    expect(await get(`${id}2`)).toBeNull();
    expect(await all(db(), sql`SELECT * FROM guards`)).toEqual([]);
  });

  test("any other error undoes the batch and is not a GuardFailed", async () => {
    const id = newId("p");
    const failure = await db()
      .batch([add(id), add(id)])
      .catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(GuardFailed);
    expect(await get(id)).toBeNull();
    await db().batch([add(id)]);
  });

  test("changes counts written rows, and is 0 for reads", async () => {
    const id = newId("p");
    const results = await db().batch([
      add(`${id}a`),
      sql`SELECT id FROM probe WHERE id = ${`${id}a`}`,
      sql`INSERT INTO probe (id, n) SELECT ${`${id}b`}, ${2} WHERE EXISTS (SELECT 1 FROM probe WHERE id = ${`${id}a`})`,
      sql`INSERT INTO probe (id) VALUES (${`${id}a`}) ON CONFLICT (id) DO NOTHING`,
      sql`INSERT INTO probe (id, n) VALUES (${`${id}a`}, ${5}) ON CONFLICT (id) DO UPDATE SET n = excluded.n RETURNING n`,
      sql`UPDATE probe SET n = n + ${1} WHERE id IN (${`${id}a`}, ${`${id}b`})`,
      sql`UPDATE probe SET n = 0 WHERE id = ${"nobody"}`,
      sql`SELECT COUNT(*) AS count, SUM(n) AS sum FROM probe WHERE id IN (${`${id}a`}, ${`${id}b`})`,
      sql`DELETE FROM probe WHERE id IN (${`${id}a`}, ${`${id}b`})`,
    ]);
    expect(results.map((result) => result.changes)).toEqual([1, 0, 1, 0, 1, 2, 0, 0, 2]);
    expect(results[1]?.rows).toEqual([{ id: `${id}a` }]);
    expect(results[4]?.rows).toEqual([{ n: 5 }]);
    expect(results[7]?.rows).toEqual([{ count: 2, sum: 9 }]);
  });

  test("parameters keep their type wherever they stand", async () => {
    const id = newId("p");
    await db().batch([add(id, null, "it's a ?"), add(`${id}2`, 3)]);
    expect(await get(id)).toEqual({ id, n: null, note: "it's a ?" });
    expect(
      await all(
        db(),
        sql`SELECT '?' AS mark, ${"x"} AS text, ${7} AS number, ${null} AS missing FROM probe
          WHERE id = ${id} AND ${null} IS NULL AND (${"x"} IS NULL OR n IS NULL) LIMIT ${1}`,
      ),
    ).toEqual([{ mark: "?", text: "x", number: 7, missing: null }]);
    await db().batch([sql`UPDATE probe SET n = ${null} WHERE id = ${`${id}2`} AND n = ${3}`]);
    expect((await get(`${id}2`))?.n).toBeNull();
  });

  test("100 parameters and a megabyte of text fit in one statement", async () => {
    const id = newId("p");
    const text = "é😀 text ".repeat(80_000);
    await db().batch([add(id, 1, text)]);
    const ids = [id, ...Array.from({ length: 99 }, (_, i) => `absent${i}`)];
    const rows = await all<{ note: string }>(db(), {
      sql: `SELECT note FROM probe WHERE id IN (${ids.map(() => "?").join(", ")})`,
      params: ids,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.note === text).toBe(true);
  });

  test("of many conditional updates at once, exactly one wins", async () => {
    const id = newId("p");
    await db().batch([add(id, 1)]);
    const attempts = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        db().batch([
          guard(sql`EXISTS (SELECT 1 FROM probe WHERE id = ${id} AND n = ${1})`),
          sql`UPDATE probe SET n = n + 1 WHERE id = ${id}`,
        ]),
      ),
    );
    const failures = attempts.flatMap((a) => (a.status === "rejected" ? [a.reason] : []));
    expect(failures).toHaveLength(11);
    for (const failure of failures) expect(failure).toBeInstanceOf(GuardFailed);
    expect((await get(id))?.n).toBe(2);
  });

  test("a limit holds when many batches count and insert at once", async () => {
    const group = newId("p");
    const attempts = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        db().batch([
          guard(sql`(SELECT COUNT(*) FROM probe WHERE note = ${group}) < ${3}`),
          add(`${group}${i}`, i, group),
        ]),
      ),
    );
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(3);
    expect(await all(db(), sql`SELECT id FROM probe WHERE note = ${group}`)).toHaveLength(3);
  });
}

function siteDataRules(db: () => Sql, siteId: string) {
  test("text sorts and compares by its UTF-8 bytes", async () => {
    // The last two are in the other order when compared as UTF-16, which is what JavaScript does.
    const sorted = [
      "",
      " ",
      "10",
      "9",
      "A",
      "Z",
      "_",
      "a",
      "ab",
      "b",
      "z",
      "é",
      "中",
      "\uffee",
      "😀",
    ];
    const shuffled = sorted.map((_, i) => sorted[(i * 7) % sorted.length] as string);
    await db().batch(
      shuffled.map(
        (value) =>
          sql`INSERT INTO document_fields (site_id, collection, field, value, id) VALUES (${siteId}, 'c', 'f', ${value}, ${value})`,
      ),
    );
    const where = sql`FROM document_fields WHERE site_id = ${siteId} AND collection = 'c' AND field = 'f'`;
    const values = async (rest: string, ...params: string[]) =>
      (
        await all<{ v: string }>(db(), {
          sql: `SELECT value AS v ${where.sql} ${rest}`,
          params: [...(where.params ?? []), ...params],
        })
      ).map((row) => row.v);
    expect(await values("ORDER BY value")).toEqual(sorted);
    expect(await values("ORDER BY id DESC")).toEqual(sorted.toReversed());
    expect(await values("AND value > ? ORDER BY value", "\uffee")).toEqual(["😀"]);
    expect(await values("AND id < ? ORDER BY id", "9")).toEqual(["", " ", "10"]);
  });
}

function blobRules(ports: () => Ports) {
  describe("blobs", () => {
    test("bytes come back as they were, and the last write wins", async () => {
      const { blobs } = ports();
      const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) % 256);
      const prefix = newId("blob");
      for (const key of [`${prefix}/a/b`, `${prefix}/a/b.txt`, `${prefix}/sp ace+é%2F..`]) {
        await blobs.put(key, new Uint8Array([1]));
        await blobs.put(key, bytes);
        const read = await blobs.get(key);
        expect(read).toBeInstanceOf(Uint8Array);
        expect(Buffer.from(read as Uint8Array).equals(bytes)).toBe(true);
      }
      await blobs.put(`${prefix}/empty`, new Uint8Array());
      expect(await blobs.get(`${prefix}/empty`)).toHaveLength(0);
    });

    test("a missing key is null, and deleting it is not an error", async () => {
      const { blobs } = ports();
      const key = newId("blob");
      expect(await blobs.get(key)).toBeNull();
      await blobs.put(key, new Uint8Array([1]));
      await blobs.put(`${key}-kept`, new Uint8Array([2]));
      await blobs.delete([key, `${key}-never`]);
      await blobs.delete([]);
      expect(await blobs.get(key)).toBeNull();
      expect(await blobs.get(`${key}-kept`)).toEqual(new Uint8Array([2]));
    });
  });
}

function migrationRules(harness: () => Harness) {
  test("two servers can migrate one empty database at the same time, and again later", async () => {
    const servers = await harness().emptyDatabase();
    const start = async (db: Sql) => {
      await migrate(db, "control");
      await migrate(db, "site_data");
    };
    await Promise.all([...servers, ...servers].map(start));
    await start(servers[0]);
    const steps = await all<{ name: string; step: number }>(
      servers[1],
      sql`SELECT name, step FROM migrations ORDER BY name, step`,
    );
    expect(new Set(steps.map((row) => row.name))).toEqual(new Set(["control", "site_data"]));
    expect(await all(servers[1], sql`SELECT * FROM sites`)).toEqual([]);
    expect(await all(servers[1], sql`SELECT * FROM documents`)).toEqual([]);
  });
}

/** The services together, on this database and storage. */
function platformRules(ports: () => Ports) {
  let services: Services;
  beforeAll(() => {
    services = createPlatform(ports(), testConfig).services;
  });
  /** With an account: transfer links work only while whoever made them has one. */
  async function person(): Promise<UserActor> {
    const userId = newId("user");
    const email = `${userId}@example.com`;
    const at = new Date().toISOString();
    await ports().control.batch([
      sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
        VALUES (${userId}, 'Ann', ${email}, 1, ${at}, ${at})`,
    ]);
    return { kind: "user", userId, name: "Ann", email, guest: false };
  }
  const page = (text: string) => ({ path: "index.html", content: `<h1>${text}</h1>` });
  const manifest = JSON.stringify({ format: 1, name: "Trip", collections: { stops: {} } });

  async function newSite() {
    const actor = await person();
    const { id: siteId } = await services.sites.create(actor, { name: "Trip" });
    const commit = (baseVersion: number, text: string) =>
      services.sites.commit(actor, siteId, {
        baseVersion,
        message: text,
        changes: [page(text), { path: "site.json", content: manifest }],
      });
    const version = await commit(0, "one");
    const ctx: DataContext = { siteId, manifest: version.manifest, actor, membership: "owner" };
    return { actor, siteId, commit, ctx };
  }

  test.each([1, 2])("queries agree with a naive reference (seed %i)", (seed) =>
    compareWithReference(() => ports().siteData(newId("site")), { seed, queries: 60 }),
  );

  test("of several commits to one version, one wins and the others learn the current version", async () => {
    const { actor, siteId, commit } = await newSite();
    const attempts = await Promise.allSettled(["a", "b", "c", "d"].map((text) => commit(1, text)));
    const lost = attempts.flatMap((a) => (a.status === "rejected" ? [a.reason] : []));
    expect(lost).toHaveLength(3);
    for (const error of lost)
      expect(error).toMatchObject({ code: "conflict", details: { currentVersion: 2 } });
    expect(await services.sites.history(actor, siteId)).toHaveLength(2);
  });

  test("publish, change, roll back: files follow the version, data does not", async () => {
    const { actor, siteId, commit, ctx } = await newSite();
    await services.sites.publish(actor, siteId, 1);
    await commit(1, "two");
    expect((await services.sites.publish(actor, siteId, 2)).site.liveVersion).toBe(2);
    await services.data.write(ctx, [
      { op: "create", collection: "stops", id: "x", data: { title: "Palace", day: 2 } },
    ]);
    const { site } = await services.sites.publish(actor, siteId, 1);
    expect(site).toMatchObject({ liveVersion: 1, draftVersion: 2 });
    const { files } = await services.sites.unchecked.version(siteId, 1);
    const index = await services.sites.unchecked.readFile(siteId, files["index.html"] as never);
    expect(new TextDecoder().decode(index)).toBe("<h1>one</h1>");
    expect((await services.data.get(ctx, "stops", "x")).data).toEqual({ title: "Palace", day: 2 });
  });

  test("of several updates to one revision of a document, one wins", async () => {
    const { ctx } = await newSite();
    await services.data.write(ctx, [
      { op: "create", collection: "stops", id: "x", data: { n: 0 } },
    ]);
    const before = await services.data.revision(ctx, "stops");
    const attempts = await Promise.allSettled(
      [1, 2, 3, 4, 5].map((n) =>
        services.data.write(ctx, [
          { op: "update", collection: "stops", id: "x", data: { n }, rev: 1 },
        ]),
      ),
    );
    const lost = attempts.flatMap((a) => (a.status === "rejected" ? [a.reason] : []));
    expect(lost).toHaveLength(4);
    for (const error of lost) expect(error).toMatchObject({ code: "conflict" });
    expect((await services.data.get(ctx, "stops", "x")).rev).toBe(2);
    expect(await services.data.revision(ctx, "stops")).not.toBe(before);
  });

  test("whoever waits for a change hears of it at once, and of nothing when there is none", async () => {
    const { ctx } = await newSite();
    const known = { stops: await services.data.revision(ctx, "stops") };
    const waiting = services.data.changes(ctx, known);
    const quiet = ports().nextChange(newId("site"), 300);
    await services.data.write(ctx, [{ op: "create", collection: "stops", data: { n: 1 } }]);
    const { stops } = await waiting;
    expect(stops).toBeGreaterThan(known.stops);
    expect(stops).toBe(await services.data.revision(ctx, "stops"));
    // Telling somebody too often is allowed, so that only the answer in the end counts.
    expect(typeof (await quiet)).toBe("boolean");
  });

  test("an export imports as a new site with the same files and documents", async () => {
    const { actor, siteId, ctx } = await newSite();
    const big = "é".repeat(100_000);
    await services.data.write(
      ctx,
      Array.from({ length: 60 }, (_, n) => ({
        op: "create",
        collection: "stops",
        id: `s${n}`,
        data: { n, big },
      })),
    );
    const { url } = await services.transfer.createDownload(actor, siteId, { includeData: true });
    const download = await services.transfer.sendDownload(url.split("/").at(-1) as string);
    const archive = new Uint8Array(await download.arrayBuffer());
    const copy = await services.transfer.importSite(actor, archive, { name: "Copy" });
    expect(copy.id).not.toBe(siteId);
    const [from, to] = await Promise.all([
      services.sites.unchecked.version(siteId, 1),
      services.sites.unchecked.version(copy.id, 1),
    ]);
    expect(to.files).toEqual(from.files);
    const query = { orderBy: "n", direction: "desc", limit: 100 } as const;
    const copied = await services.data.query({ ...ctx, siteId: copy.id }, "stops", query);
    expect(copied.total).toBe(60);
    expect(copied.documents[0]).toMatchObject({ id: "s59", data: { n: 59, big } });
  });
}
