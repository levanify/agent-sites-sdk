import { Result } from "effect";
import { expect, test } from "vitest";
import {
  type DocumentSchema,
  describeAccess,
  parseManifest,
  pathProblem,
  readStoredManifest,
  schemaValidator,
  Work,
} from "../src/index.ts";
import { manifestOf } from "./support.ts";

const site = (extra: object) => JSON.stringify({ format: 1, name: "Trip", ...extra });
const parsed = (extra: object) => manifestOf({ format: 1, name: "Trip", ...extra });

test("a collection without rules is open to editors only", () => {
  expect(describeAccess(parsed({ collections: { notes: {} } }))).toEqual([
    "notes: only editors can read, add, change and delete.",
  ]);
});

test("access is described per kind of person, most open first", () => {
  const access = { read: "anyone", create: "viewer", update: "viewer" };
  expect(describeAccess(parsed({ collections: { stops: { access } } }))).toEqual([
    "stops: anyone who can open the site can read; people the site is shared with can add and change; only editors can delete.",
  ]);
});

test("mistakes are reported with their place in the file", () => {
  const result = parseManifest(
    site({
      collections: { notes: { acess: {} } },
      sources: { rate: { url: "http://example.com", into: "rates" } },
      hosts: ["https://example.com/x"],
    }),
  );
  expect(result.ok).toBe(false);
  const text = result.ok ? "" : result.problems.join("\n");
  expect(text).toContain("collections.notes");
  expect(text).toContain("acess");
  expect(text).toContain("use an https:// URL");
  expect(text).toContain("bare public host name");
});

test("a source must write to a declared collection, and rows need a key", () => {
  const url = "https://api.example.com/x";
  const undeclared = parseManifest(site({ sources: { rate: { url, into: "rates" } } }));
  expect(undeclared.ok ? [] : undeclared.problems.join()).toContain('"rates" is not declared');
  const noKey = parseManifest(
    site({ collections: { rates: {} }, sources: { rate: { url, into: "rates", mode: "rows" } } }),
  );
  expect(noKey.ok ? [] : noKey.problems.join()).toContain('needs "key"');
});

const inSchema = (schema: unknown) => {
  const result = parseManifest(site({ collections: { notes: { schema } } }));
  return result.ok ? "" : result.problems.join("\n");
};
const check = (schema: DocumentSchema, data: unknown) =>
  Result.getOrThrow(schemaValidator(schema)(data, new Work(1_000_000)));

test.each<[string, unknown, string]>([
  ["a reference", { properties: { a: { $ref: "#" } } }, "notes.schema.properties.a: the keyword"],
  ["a typo", { items: { typ: "string" } }, 'schema.items: the keyword "typ" is not supported'],
  ["a type that is none", { type: "text" }, "schema.type: must be one"],
  ["a schema that is none", [], "must be a schema"],
  ["lookahead", { pattern: "(?=a)" }, "schema.pattern: the pattern uses (?"],
  ["a backreference", { pattern: "(a)\\1" }, "schema.pattern: the pattern cannot be read"],
  ["an open bracket", { pattern: "(" }, "a ( that is not closed"],
  ["repeats of repeats", { pattern: "((a{99}){99}){99}" }, "too large"],
  [
    "many large patterns",
    { anyOf: Array.from({ length: 900 }, () => ({ pattern: "(a|b){300}" })) },
    "too much together",
  ],
  [
    "deep nesting",
    Array.from({ length: 20 }).reduce((items) => ({ items }), {}),
    "at most 16 deep",
  ],
  ["great length", { enum: ["x".repeat(40_000)] }, "at most 32000 characters"],
])("a schema with %s is refused with its place", (_, schema, message) => {
  expect(inSchema(schema)).toContain(message);
});

test("reading a site.json ends soon, whatever its schemas ask for", () => {
  // Alone each of these is fine. Preparing one such class takes the built-in engine 100 ms.
  const schema = (from: number) => ({
    anyOf: Array.from({ length: 28 }, (_, i) => ({
      pattern: `[${"\\p{C}".repeat(180)}${String.fromCodePoint(from + i)}]`,
    })),
  });
  const collections = (each: (index: number) => unknown) =>
    Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`c${i}`, { schema: each(i) }]));
  const started = performance.now();
  expect(
    parseManifest(site({ collections: collections((i) => schema(0x4e00 + i * 100)) })).ok,
  ).toBe(true);
  expect(performance.now() - started).toBeLessThan(10_000);

  // One budget for all collections: one passes alone, six do not.
  const large = { anyOf: Array.from({ length: 200 }, () => ({ pattern: "(a|b){300}" })) };
  expect(inSchema(large)).toBe("");
  const all = parseManifest(site({ collections: collections(() => large) }));
  expect(all.ok ? "" : all.problems.join("\n")).toMatch(
    /collections\.c\d\.schema: .*too much together/,
  );
});

test("checking documents is charged for what it costs, and builds no message nobody reads", () => {
  const items = Array(130_000).fill(0);
  const schemas: DocumentSchema[] = [
    { enum: ["\u0001".repeat(5_000)] },
    { const: "\u0001".repeat(5_000) },
    { type: Array(4_000).fill("null") },
  ];
  const started = performance.now();
  for (const schema of schemas)
    expect(
      schemaValidator({ items: { anyOf: [schema, {}] } })(items, new Work(10_000_000)),
    ).toEqual(Result.succeed([]));
  expect(performance.now() - started).toBeLessThan(10_000);

  const steps = (schema: DocumentSchema, data: unknown) => {
    const work = new Work(1e9);
    schemaValidator(schema)(data, work);
    return 1e9 - work.left;
  };
  const text = "é".repeat(10_000);
  expect(steps({ enum: ["a"] }, text)).toBeGreaterThan(2_000);
  expect(steps({ maxLength: 9_000 }, text)).toBeGreaterThan(5_000);
  expect(steps({ pattern: "[\\p{L}\\p{N}\\p{P}]b" }, text)).toBeGreaterThan(200_000);
  expect(steps({ required: Array(1_000).fill("a") }, { a: 1 })).toBeGreaterThan(5_000);
  expect(
    steps({ additionalProperties: false }, Object.fromEntries([...text].map((_, i) => [i, 0]))),
  ).toBeLessThan(1_000);
});

test("a long list of mistakes is cut short, and so is a site.json that is too large", () => {
  const wrong = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`C${i}`, {}]));
  const result = parseManifest(site({ collections: wrong }));
  expect(result.ok ? [] : result.problems).toHaveLength(21);
  expect(result.ok ? "" : result.problems.at(-1)).toBe("And 481 more problems.");
  expect(parseManifest(site({ $schema: "x".repeat(300_000) }))).toMatchObject({
    problems: ["site.json can have at most 204800 bytes."],
  });
});

test("a source sends at most 20 headers", () => {
  const withHeaders = (count: number) => {
    const headers = Object.fromEntries(Array.from({ length: count }, (_, i) => [`x-${i}`, "a"]));
    const source = { url: "https://api.example.com/x", into: "notes", headers };
    const result = parseManifest(site({ collections: { notes: {} }, sources: { rate: source } }));
    return result.ok ? "" : result.problems.join();
  };
  expect(withHeaders(20)).toBe("");
  expect(withHeaders(21)).toContain("sources.rate.headers: a source sends at most 20 headers");
});

test("whoever has no steps left stops, and is not told that the document is fine", () => {
  const long = { list: Array.from({ length: 1_000 }, () => ({ text: "a".repeat(100) })) };
  const items = { properties: { text: { pattern: "(a|b)*c", type: "string" as const } } };
  const work = new Work(5_000);
  const found = schemaValidator({ properties: { list: { items } } })(long, work);
  expect(Result.isFailure(found) && found.failure._tag).toBe("TooMuchWork");
  // It gave up in the text it was reading, and did not start on the others.
  expect(work.left).toBeGreaterThan(-1_000);
});

test("each keyword of a schema holds", () => {
  const cases: [DocumentSchema, unknown[], unknown[]][] = [
    [{ type: "integer" }, [1, 2.0], [1.5, "1", null]],
    [{ type: ["string", "null"] }, ["", null], [0, {}, []]],
    [{ type: "object" }, [{}], [[], null]],
    [{ enum: ["a", 1, null] }, ["a", 1, null], ["b", "1", false]],
    [{ const: false }, [false], [0, null]],
    [{ anyOf: [{ type: "null" }, { minimum: 3 }] }, [null, 3], [2]],
    [
      { minLength: 2, maxLength: 3 },
      ["ab", "\u{1F600}\u{1F600}\u{1F600}"],
      ["a", "\u{1F600}", "abcd"],
    ],
    [{ minimum: 1, exclusiveMaximum: 2 }, [1, 1.9], [0.9, 2]],
    [{ exclusiveMinimum: 1, maximum: 2 }, [1.1, 2], [1, 2.1]],
    [{ multipleOf: 0.1 }, [0.3, 7], [0.35]],
    [{ items: { type: "string" }, minItems: 1, maxItems: 2 }, [["a"]], [[], [1], ["a", "b", "c"]]],
    [
      { properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false },
      [{ a: 1 }],
      [{}, { a: "1" }, { a: 1, b: 1 }, { a: 1, constructor: 1 }],
    ],
    [{ required: ["toString"] }, [{ toString: 1 }], [{}]],
    [{ additionalProperties: { type: "number" } }, [{ x: 1 }], [{ x: "1" }]],
    [{ pattern: "b" }, ["abc"], ["ac"]],
    [{ format: "date" }, ["2027-01-15"], ["2027-13-15", "15 January"]],
    [{ format: "date-time" }, ["2027-01-15T08:00:00.000Z"], ["2027-01-15"]],
    [{ format: "email" }, ["ann@example.com"], ["ann@example", "ann"]],
    [{ format: "uri" }, ["https://example.com/a?b"], ["example.com"]],
    [{ format: "uuid" }, ["123e4567-e89b-12d3-a456-426614174000"], ["123e4567"]],
  ];
  for (const [schema, good, bad] of cases) {
    expect(inSchema(schema)).toBe("");
    for (const data of good)
      expect([schema, data, check(schema, data)]).toEqual([schema, data, []]);
    for (const data of bad)
      expect([schema, data, check(schema, data).length]).toEqual([schema, data, 1]);
  }
});

test("patterns mean what they mean in JavaScript", () => {
  const patterns = [
    String.raw`^\d{4}-\d{2}-\d{2}$`,
    String.raw`^(\d{2}:\d{2})?$`,
    "^(a|ab)(c|bcd)*$",
    "^(a*)*$|^$x",
    "(?:a|b){2,3}c?",
    "a{0}b{2,}?",
    "[^a-c\\]\\d]+",
    "^.$",
    String.raw`\u{1F600}|\.|\s`,
    String.raw`^\p{Lu}`,
    "a||b",
    String.raw`[\p{Lu}\d-]`,
    String.raw`^[^\S\n]?.$`,
    String.raw`[+--\x31]|[^\W\p{Ll}]|[\u{1F600}-\u{1F602}]`,
    String.raw`\D\W\S|[]|b[^]a`,
    "^\u{1F600}?$",
  ];
  const alphabet = ["", "a", "b", "c", "d", "1", "É", "\u{1F600}", ".", "\n"];
  const texts = alphabet.flatMap((x) => alphabet.flatMap((y) => alphabet.map((z) => x + y + z)));
  texts.push("2027-01-15", "12:30", "12:3", "abcdbcd");
  for (const pattern of patterns) {
    const native = new RegExp(pattern, "u");
    const matches = (text: string) => !check({ pattern }, text).length;
    expect([pattern, texts.filter(matches)]).toEqual([
      pattern,
      texts.filter((text) => native.test(text)),
    ]);
  }
});

test.each(["/a", "a/", "a//b", "../a", "a/./b", "a\\b", "_sites/x", "", "a\0b"])(
  "refuses the path %j",
  (path) => expect(pathProblem(path)).not.toBeNull(),
);
test.each(["index.html", "a/b.js", "行程/第一天.html", "_sitesx/a"])(
  "accepts the path %j",
  (path) => expect(pathProblem(path)).toBeNull(),
);

test("a version stored by an earlier release reads as if today's fields had been left out", () => {
  const stored = {
    format: 1,
    name: "Trip",
    collections: { stops: { access: { read: "anyone" } } },
  };
  const written = JSON.stringify({
    ...stored,
    sources: { weather: { url: "https://a.example/" } },
  });
  const manifest = readStoredManifest(written);
  expect(manifest).toMatchObject({ name: "Trip", hosts: [], description: "" });
  // What was never said is for editors, and never for more people than that.
  expect(manifest.collections.stops?.access).toEqual({
    ...{ read: "anyone", create: "editor", update: "editor", delete: "editor" },
  });
  expect(manifest.sources.weather).toMatchObject({ headers: {}, mode: "snapshot" });
});
