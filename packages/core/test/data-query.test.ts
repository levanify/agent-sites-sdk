import { LIMITS } from "@agent-sites/format";
import { expect, test } from "vitest";
import type { Query } from "../src/contracts.ts";
import { dataFixture, visitor } from "./data-fixture.ts";
import { compareWithReference } from "./data-reference.ts";
import { memorySql } from "./support.ts";

test.each([1, 2, 3])("queries agree with a naive reference (seed %i)", (seed) =>
  compareWithReference(memorySql, { seed }),
);

test("pages neither repeat nor skip while others insert and delete", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  const add = (id: string, n: number) =>
    data.write(editor, [{ op: "create", collection: "items", id, data: { n } }]);
  for (let n = 0; n < 9; n++) await add(`d${n}`, n);
  const query: Query = { orderBy: "n", limit: 3 };
  const one = await data.query(editor, "items", query);
  await add("before", 0.5);
  await add("after", 4.5);
  await data.write(editor, [{ op: "delete", collection: "items", id: "d2" }]); // the cursor's own
  const two = await data.query(editor, "items", { ...query, cursor: one.nextCursor as string });
  const three = await data.query(editor, "items", { ...query, cursor: two.nextCursor as string });
  const ids = [one, two, three].flatMap((page) => page.documents.map(({ id }) => id));
  expect(ids).toEqual(["d0", "d1", "d2", "d3", "d4", "after", "d5", "d6", "d7"]);
});

test("a cursor only continues the query it came from", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  await data.write(
    editor,
    ["a", "b"].map((id) => ({ op: "create", collection: "items", id, data: { n: 1 } })),
  );
  const { nextCursor } = await data.query(editor, "items", { orderBy: "n", limit: 1 });
  const cursor = nextCursor as string;
  const nul = btoa(JSON.stringify(["n", "asc", "4\0", "a"]));
  for (const query of [
    { orderBy: "n", cursor: "nonsense!" },
    { orderBy: "n", cursor: "" },
    { orderBy: "n", cursor: btoa("[1]") },
    { orderBy: "n", cursor: nul },
    { orderBy: "m", cursor },
    { orderBy: "n", direction: "desc", cursor },
  ] as Query[])
    await expect(data.query(editor, "items", query)).rejects.toMatchObject({ code: "invalid" });
});

test("a filter on a time means the moment, however it is written", async () => {
  const { data, editor, ports } = await dataFixture({ items: {} });
  for (const [id, at] of [
    ["exact", "2027-01-15T08:00:00.000Z"],
    ["later", "2027-01-15T08:00:00.500Z"],
  ] as const) {
    ports.clock = new Date(at);
    await data.write(editor, [{ op: "create", collection: "items", id, data: {} }]);
  }
  const ids = async (where: Query["where"]) =>
    (await data.query(editor, "items", { where })).documents.map(({ id }) => id);
  for (const moment of [
    "2027-01-15T08:00:00.000Z",
    "2027-01-15T08:00:00Z",
    "2027-01-15T08:00Z",
    "2027-01-15T16:00:00+08:00",
    "2027-01-15T08:00:00",
  ]) {
    expect(await ids({ createdAt: moment }), moment).toEqual(["exact"]);
    expect(await ids({ updatedAt: { in: [moment] } }), moment).toEqual(["exact"]);
    expect(await ids({ createdAt: { gte: moment } }), moment).toEqual(["exact", "later"]);
    expect(await ids({ createdAt: { gt: moment } }), moment).toEqual(["later"]);
    expect(await ids({ createdAt: { lte: moment } }), moment).toEqual(["exact"]);
  }
  expect(await ids({ createdAt: { gte: "2027-01-15", lt: "2027-01-16" } })).toHaveLength(2);
  expect(await ids({ createdAt: { ne: null } })).toHaveLength(2);
});

test("questions that cannot be answered are refused with a reason", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  const many = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [name, 1]));
  for (const query of [
    { limit: 0 },
    { limit: LIMITS.pageSize + 1 },
    { limit: 1.5 },
    { direction: "up" },
    { where: many },
    { where: { a: {} } },
    { where: { a: { like: "x" } } },
    { where: { a: { constructor: 1 } } },
    { where: { a: { eq: { b: 1 } } } },
    { where: { a: { in: Array(21).fill(1) } } },
    { where: { a: "\0" } },
    { where: { "\0": 1 } },
    { where: { createdAt: { gte: "yesterday" } } },
    { where: { createdAt: { gte: "2027-13-01" } } },
    { where: { updatedAt: { gte: 1_800_000_000_000 } } },
    { where: { updatedAt: true } },
    { orderBy: "x".repeat(201) },
  ] as unknown as Query[])
    await expect(data.query(editor, "items", query), JSON.stringify(query)).rejects.toMatchObject({
      code: "invalid",
    });
});

test("a page ends early when its documents are large, and the next one goes on", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  // Three bytes a character, to tell bytes from characters.
  const text = "\u4e2d".repeat(80_000);
  for (let from = 0; from < 40; from += 10)
    await data.write(
      editor,
      Array.from({ length: 10 }, (_, n) => ({
        op: "create",
        collection: "items",
        id: `d${from + n}`,
        data: { n: from + n, text },
      })),
    );
  const seen: unknown[] = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await data.query(editor, "items", { orderBy: "n", limit: 30, cursor });
    expect(page.total).toBe(40);
    seen.push(...page.documents.map((one) => one.data.n));
    sizes.push(page.documents.length);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(Array.from({ length: 40 }, (_, n) => n));
  expect(sizes).toEqual([17, 17, 6]);
});

test("the largest allowed query stays within 100 parameters", async () => {
  const { data, editor, statements } = await dataFixture({ items: {} });
  const values = Array.from({ length: LIMITS.valuesPerInFilter }, (_, n) => `v${n}`);
  const condition = { in: values, eq: "v1", ne: "x", gt: "a", gte: "a", lt: "z", lte: "z" };
  const fields = Array.from({ length: LIMITS.filtersPerQuery }, (_, n) => `f${n}`);
  const document = Object.fromEntries(fields.map((field) => [field, "v1"]));
  await data.write(editor, [
    { op: "create", collection: "items", id: "yes1", data: document },
    { op: "create", collection: "items", id: "yes2", data: document },
    { op: "create", collection: "items", id: "no", data: { ...document, f4: "v2" } },
  ]);
  const where = Object.fromEntries(fields.map((field) => [field, condition]));
  const query: Query = { where, orderBy: "f0", limit: 1 };
  const { nextCursor } = await data.query(editor, "items", query);
  const page = await data.query(editor, "items", { ...query, cursor: nextCursor as string });
  expect(page).toMatchObject({ total: 2, nextCursor: null, documents: [{ id: "yes2" }] });
  expect(Math.max(...statements.map(({ params = [] }) => params.length))).toBeLessThanOrEqual(100);
});

test("sorting a large collection does not compare every document with every other", async () => {
  const { data, editor, sql, siteId } = await dataFixture({ items: {} });
  const numbers = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)`;
  await sql.batch([
    {
      sql: `${numbers} INSERT INTO documents (site_id, collection, id, rev, author_id, attribution, outside, created_at, updated_at, data)
        SELECT ?, 'items', 'd' || i, 1, 'user:x', '{}', 0, '', '', '{}' FROM n`,
      params: [siteId],
    },
    {
      sql: `${numbers} INSERT INTO document_fields (site_id, collection, field, value, id)
        SELECT ?, 'items', 'n', '4' || i, 'd' || i FROM n`,
      params: [siteId],
    },
  ]);
  const start = performance.now();
  const page = await data.query(editor, "items", { orderBy: "n", where: { n: { ne: "7" } } });
  expect(page.total).toBe(19_999);
  expect(performance.now() - start).toBeLessThan(10_000);
});

test("at read level author, a page and its total hold only the reader's own documents", async () => {
  const { data, editor, as } = await dataFixture({
    notes: { access: { read: "author", create: "anyone" } },
  });
  const [ann, bob] = [as(visitor("ann")), as(visitor("bob"))];
  for (const [ctx, id] of [
    [ann, "a1"],
    [ann, "a2"],
    [bob, "b1"],
  ] as const)
    await data.write(ctx, [{ op: "create", collection: "notes", id, data: { id } }]);
  const page = await data.query(ann, "notes", { orderBy: "id" });
  expect(page.total).toBe(2);
  expect(page.documents.map(({ id, mine }) => [id, mine])).toEqual([
    ["a1", true],
    ["a2", true],
  ]);
  expect(await data.query(bob, "notes", { where: { id: "a1" } })).toMatchObject({ total: 0 });
  expect(await data.query(editor, "notes", {})).toMatchObject({ total: 3 });
  // Someone else editing a document does not hand it over.
  await data.write(editor, [{ op: "update", collection: "notes", id: "a1", data: { seen: true } }]);
  expect(await data.get(ann, "notes", "a1")).toMatchObject({ mine: true, by: { id: "user:ed" } });
  expect(await data.stats(ann)).toEqual([{ collection: "notes", documents: 2, undeclared: false }]);
});
