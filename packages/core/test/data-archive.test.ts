import type { ArchivedDocument } from "@agent-sites/format";
import { expect, test } from "vitest";
import type { DataContext, Write } from "../src/contracts.ts";
import { purgeSiteData } from "../src/data/index.ts";
import { all } from "../src/db/sql.ts";
import type { Statement } from "../src/ports.ts";
import { agent, dataFixture, user, visitor } from "./data-fixture.ts";

const create = (collection: string, id: string, data = {}): Write => ({
  op: "create",
  collection,
  id,
  data,
});
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}
const isWrite = (batch: Statement[]) => batch.some(({ sql }) => sql.startsWith("INSERT INTO doc"));

test("an export imports elsewhere with ids and times, but gives nobody authorship", async () => {
  const collections = { notes: { access: { read: "author", create: "anyone" } } };
  const from = await dataFixture(collections);
  const to = await dataFixture(collections);
  for (let n = 0; n < 60; n += 1)
    await from.data.write(from.as(user("ann")), [create("notes", `n${n}`, { n })]);
  const archive = await collect(from.data.exportAll(from.editor, "notes"));
  expect(archive.map(({ id }) => id)).toEqual(archive.map(({ id }) => id).sort());
  expect(archive).toHaveLength(60);
  expect(archive[0]).toEqual({
    id: "n0",
    data: { n: 0 },
    createdAt: "2027-01-15T08:00:00.000Z",
    updatedAt: "2027-01-15T08:00:00.000Z",
    origin: "visitor",
    outside: true,
  });

  await to.data.write(to.editor, [create("notes", "old")]);
  const revision = await to.data.revision(to.editor, "notes");
  await to.data.importAll(to.owner, "notes", archive);
  expect(await to.data.query(to.editor, "notes", { where: { n: { gte: 58 } } })).toMatchObject({
    total: 2,
  });
  expect((await to.data.query(to.editor, "notes", {})).total).toBe(60);
  expect(await to.data.query(to.as(user("ann")), "notes", {})).toMatchObject({ total: 0 });
  expect(await to.data.revision(to.editor, "notes")).toBeGreaterThan(revision);
  expect(await collect(to.data.exportAll(to.owner, "notes"))).toEqual(
    archive.map((document) => ({ ...document, origin: "import" })),
  );
});

test("what outsiders wrote stays marked until someone trusted writes the whole document", async () => {
  const { data, editor, owner, as } = await dataFixture({
    notes: { access: { read: "anyone", create: "anyone", update: "anyone" } },
  });
  const codex = as(agent("ed", ["read", "write"]), "editor");
  const guest = as(visitor("v"));
  const feed = as({ kind: "system", reason: "source", source: "weather" });
  const write = async (ctx: DataContext, op: "create" | "update" | "replace" | "upsert") => {
    const [result] = await data.write(ctx, [
      { op, collection: "notes", id: "n", data: { [op]: 1 } },
    ]);
    expect(await data.get(ctx, "notes", "n")).toEqual(result);
    expect((await data.query(ctx, "notes", {})).documents).toEqual([result]);
    return result?.outside;
  };
  expect(await write(guest, "create")).toBe(true);
  expect(await write(codex, "update")).toBe(true);
  expect(await write(editor, "update")).toBe(true);
  expect(await write(codex, "replace")).toBe(false);
  expect(await write(editor, "update")).toBe(false);
  expect(await write(guest, "update")).toBe(true);
  expect(await write(editor, "upsert")).toBe(false);
  expect(await write(feed, "upsert")).toBe(true);
  // Signed in, but never added to the site.
  expect(await write(editor, "replace")).toBe(false);
  expect(await write(as(user("stranger")), "update")).toBe(true);
  await data.write(editor, [{ op: "delete", collection: "notes", id: "n" }]);
  expect(await write(codex, "create")).toBe(false);

  const [own] = await collect(data.exportAll(editor, "notes"));
  expect(own?.outside).toBe(false);
  const archived = own as ArchivedDocument;
  await data.importAll(owner, "notes", [
    { ...archived, id: "clean" },
    { ...archived, id: "marked", outside: true },
    { ...archived, id: "unknown", outside: undefined },
  ]);
  const marks = (await collect(data.exportAll(editor, "notes"))).map((one) => [
    one.id,
    one.outside,
  ]);
  expect(marks).toEqual([
    ["clean", false],
    ["marked", true],
    ["unknown", true],
  ]);
});

test("export is for editors, import for the owner", async () => {
  const { data, editor, as } = await dataFixture({ items: { access: { read: "anyone" } } });
  await expect(collect(data.exportAll(as(user("vic"), "viewer"), "items"))).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(data.importAll(editor, "items", [])).rejects.toMatchObject({ code: "forbidden" });
});

test("an import that dies midway leaves the old collection as it was", async () => {
  let batches = 0;
  let dying = false;
  const { data, editor, owner, sql } = await dataFixture({ items: {} }, (batch) => {
    if (dying && isWrite(batch) && ++batches === 3) throw new Error("server died");
  });
  await data.write(editor, [create("items", "old", { n: 1 })]);
  const time = "2027-01-01T00:00:00.000Z";
  const documents = Array.from(
    { length: 250 },
    (_, n): ArchivedDocument => ({
      id: `new${n}`,
      data: { n },
      createdAt: time,
      updatedAt: time,
      origin: "member",
    }),
  );
  dying = true;
  await expect(data.importAll(owner, "items", documents)).rejects.toThrow("server died");
  dying = false;
  expect((await data.query(editor, "items", {})).documents.map(({ id }) => id)).toEqual(["old"]);
  expect(await data.stats(editor)).toEqual([
    { collection: "items", documents: 1, undeclared: false },
  ]);
  await data.importAll(owner, "items", documents);
  expect((await data.query(editor, "items", {})).total).toBe(250);
  expect(await all(sql, { sql: "SELECT DISTINCT collection FROM documents" })).toEqual([
    { collection: "items" },
  ]);
});

const TIME = "2027-01-01T00:00:00.000Z";
const archivedAs = (id: string, data = {}): ArchivedDocument => ({
  id,
  data,
  createdAt: TIME,
  updatedAt: TIME,
  origin: "member",
});

test("a move carries along collections that site.json no longer declares", async () => {
  const { data, owner, editor } = await dataFixture({});
  await data.importAll(owner, "old", [archivedAs("a", { n: 1 })]);
  expect(await collect(data.exportAll(editor, "old"))).toEqual([
    { ...archivedAs("a", { n: 1 }), origin: "import", outside: true },
  ]);
  expect(await data.stats(editor)).toEqual([{ collection: "old", documents: 1, undeclared: true }]);
  await expect(data.write(owner, [create("old", "b")])).rejects.toThrow(/site\.json/);
  await expect(data.importAll(editor, "old", [])).rejects.toMatchObject({ code: "forbidden" });
  for (const name of ["", "a~b", "a b", "nul\0"])
    await expect(data.importAll(owner, name, [])).rejects.toMatchObject({ code: "invalid" });
});

test("an import reads its documents as it stores them, not all at once", async () => {
  let made = 0;
  const madeAtInsert: number[] = [];
  const { data, owner, editor } = await dataFixture({ items: {} }, (batch) => {
    if (isWrite(batch)) madeAtInsert.push(made);
  });
  async function* documents() {
    for (; made < 120; ) yield archivedAs(`d${made}`, { n: made++ });
  }
  await data.importAll(owner, "items", documents());
  expect(madeAtInsert).toEqual([50, 100, 120]);
  expect((await data.query(editor, "items", { where: { n: 119 } })).documents[0]?.id).toBe("d119");
  expect((await data.query(editor, "items", {})).total).toBe(120);
  await data.importAll(owner, "items", []);
  expect((await data.query(editor, "items", {})).total).toBe(0);
});

test("a refused import changes nothing and leaves nothing behind", async () => {
  const { data, owner, editor, sql } = await dataFixture({ items: {} });
  await data.write(editor, [create("items", "old")]);
  const good = Array.from({ length: 60 }, (_, n) => archivedAs(`d${n}`));
  for (const bad of [
    archivedAs("d0"),
    archivedAs("a/b"),
    archivedAs("x", { a: "nul \0" }),
    { ...archivedAs("x"), createdAt: "yesterday" },
    { ...archivedAs("x"), data: [] as unknown as Record<string, unknown> },
  ])
    await expect(data.importAll(owner, "items", [...good, bad])).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringContaining("document 61"),
    });
  expect(await all(sql, { sql: "SELECT collection, id FROM documents" })).toEqual([
    { collection: "items", id: "old" },
  ]);
});

test("purging a site removes all its rows and nobody else's", async () => {
  const { data, editor, sql } = await dataFixture({ items: {} });
  await data.write(editor, [create("items", "a", { n: 1 })]);
  await data.write({ ...editor, siteId: "site_2" }, [create("items", "a", { n: 2 })]);
  await sql.batch(
    ["site_1", "site_2"].map((site) => ({
      sql: `INSERT INTO write_limits (site_id, bucket, window_start, hits) VALUES (?, 'b', '', 1)`,
      params: [site],
    })),
  );
  await purgeSiteData(sql, "site_1");
  for (const table of ["documents", "document_fields", "collections", "write_limits"])
    expect(await all(sql, { sql: `SELECT DISTINCT site_id FROM ${table}` }), table).toEqual([
      { site_id: "site_2" },
    ]);
});
