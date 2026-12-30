/**
 * Compares the data service with a naive in-memory model on random documents and queries. Takes any
 * `Sql`, so each driver can prove that its database sorts and compares as `Query` promises. Uses web
 * APIs only, because it also runs inside a Durable Object.
 */
import { LIMITS, type Manifest, parseManifest } from "@agent-sites/format";
import { expect } from "vitest";
import type { Condition, DataContext, Document, Query, Scalar, Write } from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import { migrate } from "../src/db/schema.ts";
import type { Context } from "../src/platform.ts";
import type { Sql } from "../src/ports.ts";

const START = Date.parse("2027-01-15T08:00:00.000Z");
const COLLECTION = "things";
const FIELDS = ["a", "b", "odd ' \" name", "constructor"];
const LONG = "x".repeat(LIMITS.indexedStringLength - 1);

/** Values whose order is easy to get wrong, most of all in UTF-16 or with a locale's collation. */
const VALUES: Scalar[] = [
  ...[null, false, true, 0, -0, 1, -1, 2, 10, 1.5, -1.5, 1e300, -1e300, 5e-324, -5e-324],
  ...[
    "",
    " ",
    "0",
    "10",
    "2",
    "a",
    "A",
    "b",
    "B",
    "ab",
    "a-b",
    "a b",
    "é",
    "e",
    "z",
    "_",
    "%",
    "?",
  ],
  ...["\u0001", "\uffff", "\u{1f600}", "\u{1f600}a", "true", "null"],
  // Equal in their indexed part, or cut in the middle of a surrogate pair by a careless prefix.
  ...[
    LONG,
    `${LONG}x`,
    `${LONG}xa`,
    `${LONG}xb`,
    `${LONG}\uffff`,
    `${LONG}\u{1f600}`,
    `${LONG}\u{1f600}b`,
  ],
];

export interface ReferenceOptions {
  seed?: number;
  documents?: number;
  queries?: number;
}

export async function compareWithReference(
  createSql: () => Sql | Promise<Sql>,
  { seed = 1, documents = 100, queries = 80 }: ReferenceOptions = {},
): Promise<void> {
  const random = generator(seed);
  const below = (n: number) => Math.floor(random() * n);
  const pick = <T>(items: T[]) => items[below(items.length)] as T;

  const db = await createSql();
  await migrate(db, "site_data");
  let clock = START;
  const data = createData({
    ports: { siteData: () => db, now: () => new Date(clock) },
  } as unknown as Context);
  const ctx: DataContext = {
    siteId: `site_${crypto.randomUUID()}`,
    manifest: manifestWith(COLLECTION),
    actor: { kind: "visitor", visitorId: "v" },
    membership: "editor",
  };

  const model = new Map<string, Document>();
  const randomData = () => {
    const filler = Array.from({ length: pick([0, 0, 17, 25]) }, (_, n) => [`filler${n}`, n]);
    const fields = FIELDS.filter(() => random() < 0.8).map((field) => [
      field,
      random() < 0.1 ? pick([[1], { a: 1 }]) : pick(VALUES),
    ]);
    return Object.fromEntries([...filler, ...fields]);
  };
  const write = async (writes: Write[]) => {
    clock += pick([0, 1, 1_000]);
    const results = await data.write(ctx, writes);
    for (const [index, result] of results.entries())
      if (result) model.set(result.id, result);
      else model.delete((writes[index] as { id: string }).id);
  };
  for (let n = 0; n < documents; n += 10)
    await write(
      Array.from({ length: 10 }, (_, i) => ({
        op: "create",
        collection: COLLECTION,
        id: `${pick(["a", "B", "-", "_", "z"])}${n + i}`,
        data: randomData(),
      })),
    );
  for (let n = 0; n < 15; n++) {
    const id = pick([...model.keys()]);
    await write([
      pick<Write>([
        { op: "update", collection: COLLECTION, id, data: randomData() },
        { op: "replace", collection: COLLECTION, id, data: randomData() },
        { op: "upsert", collection: COLLECTION, id, data: randomData() },
        { op: "delete", collection: COLLECTION, id },
      ]),
    ]);
  }

  const orders = [...FIELDS, "createdAt", "updatedAt", "missing", "filler20"];
  const randomValue = (field: string): Scalar =>
    field.endsWith("At")
      ? random() < 0.8
        ? spelled(START + below(clock - START + 1), pick([0, 480, -210]))
        : null
      : pick(VALUES);
  const randomCondition = (field: string): Condition => {
    if (random() < 0.3) return randomValue(field);
    const names = ["eq", "ne", "gt", "gte", "lt", "lte", "ne", "in"];
    return Object.fromEntries(
      Array.from({ length: 1 + below(2) }, () => pick(names)).map((name) => [
        name,
        name === "in"
          ? Array.from({ length: below(LIMITS.valuesPerInFilter + 1) }, () => randomValue(field))
          : randomValue(field),
      ]),
    );
  };

  for (let n = 0; n < queries; n++) {
    const where = Object.fromEntries(
      Array.from({ length: pick([0, 1, 1, 1, 2, 3]) }, () => pick(orders)).map((field) => [
        field,
        randomCondition(field),
      ]),
    );
    const query: Query = {
      where,
      orderBy: pick([undefined, ...orders]),
      direction: pick([undefined, "asc", "desc"]),
      limit: pick([15, 40, LIMITS.pageSize]),
    };
    const expected = reference([...model.values()], query);
    const actual: Document[] = [];
    let cursor: string | undefined;
    do {
      const page = await data.query(ctx, COLLECTION, { ...query, cursor });
      const context = `seed ${seed}, query ${JSON.stringify(query)}`;
      expect(page.total, context).toBe(expected.length);
      expect(page.documents.length, context).toBe(
        Math.min(query.limit as number, expected.length - actual.length),
      );
      actual.push(...page.documents);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(actual, `seed ${seed}, query ${JSON.stringify(query)}`).toEqual(expected);
  }
}

function manifestWith(collection: string): Manifest {
  const result = parseManifest(
    JSON.stringify({ format: 1, name: "Test", collections: { [collection]: {} } }),
  );
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.manifest;
}

function reference(documents: Document[], query: Query): Document[] {
  const { where = {}, orderBy = "createdAt", direction = "asc" } = query;
  const sign = direction === "asc" ? 1 : -1;
  return documents
    .filter((document) =>
      Object.entries(where).every(([field, condition]) =>
        matches(
          fieldOf(document, field),
          field.endsWith("At") ? (asStored(condition) as Condition) : condition,
        ),
      ),
    )
    .sort(
      (a, b) =>
        sign * (compare(fieldOf(a, orderBy), fieldOf(b, orderBy)) || compareText(a.id, b.id)),
    );
}

/** A moment as somebody writes it whose clock is this many minutes ahead of UTC. */
function spelled(moment: number, ahead: number): string {
  const local = new Date(moment + ahead * 60_000).toISOString().slice(0, -1);
  if (!ahead) return `${local}Z`;
  const [hours, minutes] = [Math.floor(Math.abs(ahead) / 60), Math.abs(ahead) % 60].map((part) =>
    String(part).padStart(2, "0"),
  );
  return `${local}${ahead < 0 ? "-" : "+"}${hours}:${minutes}`;
}

/** What a condition on a time compares with. */
const asStored = (operand: unknown): unknown => {
  if (Array.isArray(operand)) return operand.map(asStored);
  if (typeof operand === "string") return new Date(operand).toISOString();
  if (typeof operand !== "object" || operand === null) return operand;
  return Object.fromEntries(Object.entries(operand).map(([name, one]) => [name, asStored(one)]));
};

function fieldOf(document: Document, field: string): Scalar {
  if (field === "createdAt" || field === "updatedAt") return document[field];
  const indexed = Object.entries(document.data)
    .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
    .slice(0, LIMITS.indexedFields);
  return (indexed.find(([name]) => name === field)?.[1] ?? null) as Scalar;
}

function matches(value: Scalar, condition: Condition): boolean {
  if (condition === null || typeof condition !== "object") return value === condition;
  return Object.entries(condition).every(([operator, operand]) => {
    if (operator === "in") return (operand as Scalar[]).some((one) => one === value);
    if (operator === "eq") return value === operand;
    if (operator === "ne") return value !== operand;
    const order = compare(value, operand as Scalar);
    if (operator === "gt") return order > 0;
    if (operator === "gte") return order >= 0;
    if (operator === "lt") return order < 0;
    return order <= 0;
  });
}

function compare(a: Scalar, b: Scalar): number {
  const rank = (value: Scalar) =>
    value === null ? 0 : typeof value === "boolean" ? 1 : typeof value === "number" ? 2 : 3;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === "string") return compareText(a, b as string);
  return Number(a) < Number(b) ? -1 : Number(a) > Number(b) ? 1 : 0;
}

function compareText(a: string, b: string): number {
  const [left, right] = [a, b].map((text) =>
    Array.from(text, (character) => character.codePointAt(0) as number),
  ) as [number[], number[]];
  for (let n = 0; n < LIMITS.indexedStringLength; n++) {
    const difference = (left[n] ?? -1) - (right[n] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

/** mulberry32 */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
