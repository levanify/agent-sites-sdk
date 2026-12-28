import { type AccessLevel, type ArchivedDocument, LIMITS } from "@agent-sites/format";
import { expect, test } from "vitest";
import type { DataContext, Write } from "../src/contracts.ts";
import { canAccess, purgeSiteData } from "../src/data/index.ts";
import { all } from "../src/db/sql.ts";
import type { Statement } from "../src/ports.ts";
import { agent, dataFixture, manifest, user, visitor } from "./data-fixture.ts";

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

test("who passes which rule", () => {
  const passes = (who: Pick<DataContext, "actor" | "membership">, authorId: string | null) =>
    (["anyone", "signed-in", "viewer", "author", "editor"] as AccessLevel[])
      .filter((level) => canAccess(level, who, authorId))
      .join(" ");
  const everything = "anyone signed-in viewer author editor";
  expect(passes({ actor: visitor("v"), membership: null }, "user:x")).toBe("anyone");
  expect(passes({ actor: visitor("v"), membership: null }, "visitor:v")).toBe("anyone author");
  expect(passes({ actor: visitor("v"), membership: null }, null)).toBe("anyone author");
  expect(passes({ actor: user("u"), membership: null }, "user:x")).toBe("anyone signed-in");
  expect(passes({ actor: user("u"), membership: "viewer" }, "user:x")).toBe(
    "anyone signed-in viewer",
  );
  expect(passes({ actor: agent("u", []), membership: "viewer" }, "user:u")).toBe(
    "anyone signed-in viewer author",
  );
  expect(passes({ actor: user("u"), membership: "editor" }, "user:x")).toBe(everything);
  expect(passes({ actor: agent("u", []), membership: "owner" }, "user:x")).toBe(everything);
  expect(passes({ actor: { kind: "system", reason: "import" }, membership: null }, "x")).toBe(
    everything,
  );
});

test("a visitor's id does not collide with a person's", async () => {
  const { data, as } = await dataFixture({
    notes: { access: { read: "author", create: "anyone" } },
  });
  await data.write(as(user("same")), [create("notes", "n")]);
  await expect(data.get(as(visitor("same")), "notes", "n")).rejects.toMatchObject({
    code: "not_found",
  });
});

test("an agent needs the scope as well as its person's role", async () => {
  const { data, as } = await dataFixture({ items: {} });
  const reader = as(agent("ed", ["read"]), "editor");
  const writer = as(agent("ed", ["write"]), "editor");
  await expect(data.write(reader, [create("items", "a")])).rejects.toMatchObject({
    code: "forbidden",
    details: { missingScope: "write" },
  });
  const [document] = await data.write(writer, [create("items", "a")]);
  expect(document).toMatchObject({ by: { origin: "agent", label: "ed via Codex" }, mine: true });
  for (const read of [
    () => data.get(writer, "items", "a"),
    () => data.query(writer, "items", {}),
    () => data.revision(writer, "items"),
    () => data.stats(writer),
    () => collect(data.exportAll(writer, "items")),
  ])
    await expect(read()).rejects.toMatchObject({ details: { missingScope: "read" } });
  const weak = as(agent("vic", ["read", "write"]), "viewer");
  await expect(data.write(weak, [create("items", "b")])).rejects.toMatchObject({
    details: { rule: "create", level: "editor" },
  });
});

test("get does not tell a hidden document from a missing one", async () => {
  const { data, editor, as } = await dataFixture({ items: {} });
  await data.write(editor, [create("items", "real")]);
  const failure = (id: string, collection = "items") =>
    data.get(as(visitor("v")), collection, id).catch((error) => ({
      code: error.code,
      message: error.message.replaceAll(id, "ID").replaceAll(collection, "C"),
    }));
  const hidden = await failure("real");
  expect(hidden).toMatchObject({ code: "not_found" });
  expect(await failure("fake")).toEqual(hidden);
  expect(await failure("fake", "nowhere")).toEqual(hidden);
  expect(await failure("nul\0")).toEqual(hidden);
});

test("a denied write names the rule, and reveals a document only to those who may read it", async () => {
  const mine = { create: "anyone", update: "author", delete: "author" };
  const { data, editor, as } = await dataFixture({
    open: { access: { read: "anyone", ...mine } },
    secret: { access: { read: "editor", ...mine } },
    locked: { access: { read: "anyone", update: "viewer" } },
  });
  await data.write(
    editor,
    ["open", "secret", "locked"].map((c) => create(c, "d")),
  );
  const update = (collection: string, id: string) =>
    data.write(as(visitor("v")), [{ op: "update", collection, id, data: { hacked: true } }]);
  await expect(update("open", "d")).rejects.toMatchObject({
    code: "forbidden",
    message: expect.stringMatching(/"update" rule .*"open" is "author"/),
    details: { collection: "open", rule: "update", level: "author" },
  });
  await expect(update("secret", "d")).rejects.toMatchObject({ code: "not_found" });
  await expect(update("secret", "nope")).rejects.toMatchObject({ code: "not_found" });
  await expect(update("locked", "d")).rejects.toMatchObject({ details: { level: "viewer" } });
  await expect(update("locked", "nope")).rejects.toMatchObject({ details: { level: "viewer" } });
  expect((await data.get(editor, "open", "d")).data).toEqual({});
});

test("an update does not hand back fields the writer may not read", async () => {
  const { data, editor, as } = await dataFixture({
    polls: { access: { read: "editor", create: "editor", update: "anyone" } },
  });
  await data.write(editor, [create("polls", "p", { notes: "private" })]);
  const [result] = await data.write(as(visitor("v")), [
    { op: "update", collection: "polls", id: "p", data: { vote: 1 } },
  ]);
  expect(result?.data).toEqual({ vote: 1 });
  expect((await data.get(editor, "polls", "p")).data).toEqual({ notes: "private", vote: 1 });
});

test("what is left in an undeclared collection can be read and deleted by editors, no more", async () => {
  const { data, editor, as } = await dataFixture({ old: { access: { read: "anyone" } } });
  await data.write(editor, [create("old", "d")]);
  const later = { ...editor, manifest: manifest({}) };
  expect(await data.query(later, "old", {})).toMatchObject({ total: 1 });
  expect(await data.stats(later)).toEqual([{ collection: "old", documents: 1, undeclared: true }]);
  const stranger = { ...as(visitor("v")), manifest: manifest({}) };
  await expect(data.query(stranger, "old", {})).rejects.toMatchObject({ code: "not_found" });
  expect(await data.stats(stranger)).toEqual([]);
  for (const write of [
    create("old", "e"),
    { op: "upsert", collection: "old", id: "d", data: {} },
    { op: "update", collection: "old", id: "d", data: {} },
    create("constructor", "e"),
  ] as Write[])
    await expect(data.write(later, [write])).rejects.toThrow(/site\.json/);
  await data.write(later, [{ op: "delete", collection: "old", id: "d" }]);
  expect(await data.stats(later)).toEqual([]);
});

test("writes in a batch see earlier ones, and one failure undoes them all", async () => {
  const { data, editor, ports } = await dataFixture({ items: {} });
  const results = await data.write(editor, [
    create("items", "a", { x: 1, y: 1 }),
    { op: "update", collection: "items", id: "a", data: { y: null } },
    create("items", "b"),
    { op: "delete", collection: "items", id: "b" },
    { op: "upsert", collection: "items", id: "b", data: { again: true } },
  ]);
  expect(results.map((one) => one && [one.id, one.rev, one.data])).toEqual([
    ["a", 1, { x: 1, y: 1 }],
    ["a", 2, { x: 1, y: null }],
    ["b", 1, {}],
    null,
    ["b", 3, { again: true }],
  ]);
  ports.clock = new Date("2027-02-01T00:00:00.000Z");
  const [replaced] = await data.write(editor, [
    { op: "replace", collection: "items", id: "a", data: { z: 1 } },
  ]);
  expect(replaced).toEqual(await data.get(editor, "items", "a"));
  expect(replaced).toMatchObject({
    rev: 3,
    data: { z: 1 },
    createdAt: "2027-01-15T08:00:00.000Z",
    updatedAt: "2027-02-01T00:00:00.000Z",
  });

  const revision = await data.revision(editor, "items");
  await expect(
    data.write(editor, [
      create("items", "c"),
      { op: "delete", collection: "items", id: "a" },
      { op: "update", collection: "items", id: "missing", data: {} },
    ]),
  ).rejects.toMatchObject({ code: "not_found" });
  expect((await data.query(editor, "items", {})).total).toBe(2);
  expect(await data.revision(editor, "items")).toBe(revision);
  await data.write(editor, [{ op: "delete", collection: "items", id: "a" }]);
  expect(await data.revision(editor, "items")).toBeGreaterThan(revision);
});

test("a stale rev and a second create are conflicts that carry the current rev", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  await data.write(editor, [create("items", "a")]);
  await data.write(editor, [{ op: "update", collection: "items", id: "a", data: {} }]);
  const details = { collection: "items", id: "a", currentRev: 2 };
  for (const write of [
    { op: "update", collection: "items", id: "a", data: {}, rev: 1 },
    { op: "replace", collection: "items", id: "a", data: {}, rev: 1 },
    { op: "delete", collection: "items", id: "a", rev: 1 },
    create("items", "a"),
  ] as Write[])
    await expect(data.write(editor, [write])).rejects.toMatchObject({ code: "conflict", details });
});

test("updates that race for one document all survive", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  await data.write(editor, [create("items", "a")]);
  const names = Array.from({ length: 10 }, (_, n) => `f${n}`);
  await Promise.all(
    names.map((name) =>
      data.write(editor, [{ op: "update", collection: "items", id: "a", data: { [name]: 1 } }]),
    ),
  );
  const { data: merged, rev } = await data.get(editor, "items", "a");
  expect(Object.keys(merged).sort()).toEqual(names);
  expect(rev).toBe(11);
});

test("of two racing creates, or two updates from the same rev, one is refused", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  const outcome = async (write: Write) =>
    (await Promise.allSettled([data.write(editor, [write]), data.write(editor, [write])]))
      .map((one) => (one.status === "fulfilled" ? "stored" : one.reason.code))
      .sort();
  expect(await outcome(create("items", "a"))).toEqual(["conflict", "stored"]);
  expect(await outcome({ op: "update", collection: "items", id: "a", data: {}, rev: 1 })).toEqual([
    "conflict",
    "stored",
  ]);
});

test("invalid writes are refused before anything is stored", async () => {
  const { data, editor, statements } = await dataFixture({ items: {} });
  const nested = JSON.parse("[".repeat(10_000) + "]".repeat(10_000));
  const bad: [string, unknown][] = [
    ["invalid", create("items", "")],
    ["invalid", create("items", "a/b")],
    ["invalid", create("items", "x".repeat(129))],
    ["invalid", { op: "merge", collection: "items", id: "a", data: {} }],
    ["invalid", { op: "update", collection: "items", data: {} }],
    ["not_found", create("no\0", "a")],
    ...[null, [], "text", new Date(), { a: Number.NaN }, { a: undefined }, { a: () => 1 }].map(
      (value): [string, unknown] => ["invalid", { ...create("items", "a"), data: value }],
    ),
    ["invalid", create("items", "a", { a: "nul \0" })],
    ["invalid", create("items", "a", { deep: [{ "nul \0": 1 }] })],
    ["invalid", create("items", "a", { a: "half \ud83d" })],
    ["invalid", create("items", "a", { a: nested })],
    ["limit", create("items", "a", { a: "é".repeat(LIMITS.documentBytes / 2) })],
  ];
  for (const [code, write] of bad)
    await expect(
      data.write(editor, [create("items", "good"), write as Write]),
    ).rejects.toMatchObject({ code });
  const many = Array.from({ length: 101 }, (_, n) => create("items", `d${n}`));
  await expect(data.write(editor, many)).rejects.toMatchObject({ code: "limit" });
  expect(statements.filter((statement) => isWrite([statement]))).toEqual([]);
  await data.write(editor, many.slice(1));
  expect(Math.max(...statements.map(({ params = [] }) => params.length))).toBeLessThanOrEqual(100);
});

test("documents must fit the schema, including what an update leaves", async () => {
  const schema = {
    type: "object",
    required: ["day"],
    properties: { day: { type: "integer" }, tags: { items: { type: "string" } } },
  };
  const { data, editor } = await dataFixture({ stops: { schema } });
  await data.write(editor, [create("stops", "a", { day: 1 })]);
  await expect(
    data.write(editor, [{ op: "update", collection: "stops", id: "a", data: { day: "two" } }]),
  ).rejects.toThrow(/writes\[0\].*"stops".*day must be of type integer/);
  await expect(data.write(editor, [create("stops", "b")])).rejects.toThrow(/"day"/);
  await expect(data.write(editor, [create("stops", "b", { day: 1, tags: [1] })])).rejects.toThrow(
    /tags\[0\]/,
  );
});

test("checking documents against patterns made to be slow ends, whatever is written", async () => {
  const slow = `(${"a|".repeat(300)}a*)*b`;
  const { data, as } = await dataFixture({
    c: { access: { create: "anyone" }, schema: { properties: { a: { pattern: "^(a+)+$" } } } },
    d: { access: { create: "anyone" }, schema: { properties: { a: { pattern: slow } } } },
  });
  const started = performance.now();
  await expect(
    data.write(as(visitor("v")), [create("c", "x", { a: `${"a".repeat(31)}!` })]),
  ).rejects.toMatchObject({ code: "invalid" });
  const long = { a: "a".repeat(250_000) };
  await expect(
    data.write(as(visitor("v")), [create("d", "x", long), create("d", "y", long)]),
  ).rejects.toMatchObject({ code: "limit", message: expect.stringContaining("schema") });
  expect(performance.now() - started).toBeLessThan(10_000);
});

test("many tiny updates of one large document are not many times the work", async () => {
  const { data, editor } = await dataFixture({ items: {} });
  const large = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, 0]));
  await data.write(editor, [create("items", "a", large)]);
  const updates = (count: number) =>
    Array.from(
      { length: count },
      (_, n) => ({ op: "update", collection: "items", id: "a", data: { n } }) as Write,
    );
  await expect(data.write(editor, updates(100))).rejects.toMatchObject({
    code: "limit",
    message: expect.stringContaining("Send fewer"),
  });
  const results = await data.write(editor, updates(10));
  expect(results.at(-1)).toEqual(await data.get(editor, "items", "a"));
  // A full batch of ordinary size is far from it.
  const text = "x".repeat(40_000);
  await data.write(
    editor,
    Array.from({ length: 100 }, (_, n) => create("items", `d${n}`, { text })),
  );
});

test("a rev is not used twice for one id, however the document was replaced", async () => {
  const { data, editor, owner } = await dataFixture({ items: {} });
  const seen = new Set<number>();
  const now = async () => (await data.get(editor, "items", "x")).rev;
  const remove: Write = { op: "delete", collection: "items", id: "x" };
  const change: Write = { op: "update", collection: "items", id: "x", data: {} };
  const archived = { id: "x", data: {}, createdAt: "2027-01-01", updatedAt: "2027-01-01" };
  const steps = [
    () => data.write(editor, [create("items", "x"), change, change]),
    () => data.write(editor, [remove, create("items", "x")]),
    () => data.write(editor, [remove]).then(() => data.write(editor, [create("items", "x")])),
    () => data.write(editor, [change, remove, create("items", "x"), change]),
    () =>
      data.importAll(owner, [
        { collection: "items", documents: [{ ...archived, origin: "member" }] },
      ]),
    () => data.write(editor, [change]),
    () =>
      data.importAll(owner, [
        { collection: "items", documents: [{ ...archived, origin: "member" }] },
      ]),
  ];
  for (const step of steps) {
    const stale = [...seen];
    const written = await step();
    if (written) expect(written.at(-1)?.rev).toBe(await now());
    expect(stale).not.toContain(await now());
    for (const rev of stale)
      await expect(data.write(editor, [{ ...change, rev } as Write])).rejects.toMatchObject({
        code: "conflict",
      });
    seen.add(await now());
  }
});

test("an author has no rights over a document someone else made under the same id meanwhile", async () => {
  let meanwhile: (() => Promise<unknown>) | null = null;
  const access = { read: "author", create: "anyone", update: "author", delete: "author" };
  const { data, as, owner } = await dataFixture({ c: { access } }, async (batch) => {
    const run = isWrite(batch) && meanwhile;
    if (!run) return;
    meanwhile = null;
    await run();
  });
  const eve = as(visitor("eve"));
  const bob = as(visitor("bob"));
  await data.write(eve, [create("c", "x", { by: "eve" })]);
  meanwhile = async () => {
    await data.write(eve, [{ op: "delete", collection: "c", id: "x" }]);
    await data.write(bob, [create("c", "x", { by: "bob" })]);
  };
  await expect(
    data.write(eve, [{ op: "replace", collection: "c", id: "x", data: { by: "eve again" } }]),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await data.get(owner, "c", "x")).toMatchObject({ data: { by: "bob" } });
});

test("claiming an id first gives no rights over what an editor or a source puts there", async () => {
  const access = { read: "author", create: "anyone", update: "author", delete: "author" };
  const { data, as, editor } = await dataFixture({ c: { access } });
  const squatter = as(visitor("v"));
  const source = as({ kind: "system", reason: "source", source: "rates" }, "editor");
  for (const [id, who, op] of [
    ["a", editor, "replace"],
    ["b", editor, "upsert"],
    ["c", source, "upsert"],
  ] as const) {
    await data.write(squatter, [create("c", id, { mine: true })]);
    await data.write(who, [{ op, collection: "c", id, data: { secret: id } }]);
    await expect(data.get(squatter, "c", id)).rejects.toMatchObject({ code: "not_found" });
    await expect(
      data.write(squatter, [{ op: "upsert", collection: "c", id, data: {} }]),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await data.get(who, "c", id)).mine).toBe(true);
  }
  // Correcting one field of someone's document leaves it theirs.
  await data.write(squatter, [create("c", "d", { text: "helo" })]);
  await data.write(editor, [{ op: "update", collection: "c", id: "d", data: { text: "hello" } }]);
  expect(await data.get(squatter, "c", "d")).toMatchObject({ data: { text: "hello" }, mine: true });
});

test("refusals tell a writer who may not read the document nothing about it", async () => {
  const schema = { properties: { salary: { maxLength: 6 }, total: { type: "number" } } };
  const { data, as, editor } = await dataFixture({
    c: { schema, access: { read: "editor", create: "anyone", update: "anyone" } },
  });
  await data.write(editor, [create("c", "x", { salary: "123456", notes: "n".repeat(500) })]);
  const refusal = (who: DataContext, write: object) =>
    data.write(who, [{ collection: "c", id: "x", ...write } as Write]).then(
      () => null,
      ({ code, message, details }) => ({ code, message, details }),
    );
  const stranger = as(visitor("v"));
  const big = { op: "update", data: { pad: "x".repeat(LIMITS.documentBytes - 100) } };
  expect((await refusal(editor, big))?.details.bytes).toBeGreaterThan(LIMITS.documentBytes);
  const size = await refusal(stranger, big);
  expect(size).toMatchObject({ code: "limit", details: { limit: LIMITS.documentBytes } });
  expect(size?.details).not.toHaveProperty("bytes");
  expect(size?.message).not.toMatch(/\d{3}/);
  for (const write of [
    { op: "create", data: {} },
    { op: "update", data: {}, rev: 99 },
  ]) {
    expect((await refusal(editor, write))?.details.currentRev).toBe(1);
    const conflict = await refusal(stranger, write);
    expect(conflict?.code).toBe("conflict");
    expect(conflict?.details.currentRev).toBeUndefined();
    expect(conflict?.message).not.toMatch(/rev 1\b/);
  }
});

test("a site cannot pass its document limit, but a full one can still be changed", async () => {
  const { data, editor, owner, sql, siteId } = await dataFixture({ items: {}, more: {} });
  await sql.batch([
    {
      sql: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO documents (site_id, collection, id, rev, author_id, attribution, outside, created_at, updated_at, data)
        SELECT ?, 'items', 'd' || i, 1, 'user:x', '{}', 0, '', '', '{}' FROM n`,
      params: [LIMITS.documentsPerSite - 1, siteId],
    },
  ]);
  await data.write(editor, [create("more", "last")]);
  await expect(data.write(editor, [create("more", "extra")])).rejects.toMatchObject({
    code: "limit",
  });
  await data.write(editor, [
    { op: "delete", collection: "items", id: "d1" },
    { op: "update", collection: "items", id: "d2", data: { a: 1 } },
    create("more", "extra"),
  ]);
  const time = "2027-01-01T00:00:00.000Z";
  const archived = { data: {}, createdAt: time, updatedAt: time, origin: "member" } as const;
  await expect(
    data.importAll(owner, [
      { collection: "more", documents: ["a", "b", "c"].map((id) => ({ ...archived, id })) },
    ]),
  ).rejects.toMatchObject({ code: "limit" });
});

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
  await to.data.importAll(to.owner, [{ collection: "notes", documents: archive }]);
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
  await data.importAll(owner, [
    {
      collection: "notes",
      documents: [
        { ...archived, id: "clean" },
        { ...archived, id: "marked", outside: true },
        { ...archived, id: "unknown", outside: undefined },
      ],
    },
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
  await expect(
    data.importAll(editor, [{ collection: "items", documents: [] }]),
  ).rejects.toMatchObject({ code: "forbidden" });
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
  await expect(
    data.importAll(owner, [{ collection: "items", documents: documents }]),
  ).rejects.toThrow("server died");
  dying = false;
  expect((await data.query(editor, "items", {})).documents.map(({ id }) => id)).toEqual(["old"]);
  expect(await data.stats(editor)).toEqual([
    { collection: "items", documents: 1, undeclared: false },
  ]);
  await data.importAll(owner, [{ collection: "items", documents: documents }]);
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
  await data.importAll(owner, [{ collection: "old", documents: [archivedAs("a", { n: 1 })] }]);
  expect(await collect(data.exportAll(editor, "old"))).toEqual([
    { ...archivedAs("a", { n: 1 }), origin: "import", outside: true },
  ]);
  expect(await data.stats(editor)).toEqual([{ collection: "old", documents: 1, undeclared: true }]);
  await expect(data.write(owner, [create("old", "b")])).rejects.toThrow(/site\.json/);
  await expect(
    data.importAll(editor, [{ collection: "old", documents: [] }]),
  ).rejects.toMatchObject({ code: "forbidden" });
  for (const name of ["", "a~b", "a b", "nul\0"])
    await expect(
      data.importAll(owner, [{ collection: name, documents: [] }]),
    ).rejects.toMatchObject({ code: "invalid" });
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
  await data.importAll(owner, [{ collection: "items", documents: documents() }]);
  expect(madeAtInsert).toEqual([50, 100, 120]);
  expect((await data.query(editor, "items", { where: { n: 119 } })).documents[0]?.id).toBe("d119");
  expect((await data.query(editor, "items", {})).total).toBe(120);
  await data.importAll(owner, [{ collection: "items", documents: [] }]);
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
    await expect(
      data.importAll(owner, [{ collection: "items", documents: [...good, bad] }]),
    ).rejects.toMatchObject({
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
