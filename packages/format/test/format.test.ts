import { expect, test } from "vitest";
import {
  type DocumentSchema,
  describeAccess,
  type Manifest,
  parseManifest,
  pathProblem,
  schemaValidator,
  Work,
} from "../src/index.ts";

const site = (extra: object) => JSON.stringify({ format: 1, name: "Trip", ...extra });
const parsed = (extra: object): Manifest => {
  const result = parseManifest(site(extra));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.manifest;
};

test("a collection without rules is open to editors only", () => {
  expect(describeAccess(parsed({ collections: { notes: {} } }))).toEqual([
    "notes: only editors can read, add, change and delete.",
  ]);
});

test("access is described per kind of person, most open first", () => {
  const access = { read: "anyone", create: "viewer", update: "viewer" };
  expect(describeAccess(parsed({ collections: { stops: { access } } }))).toEqual([
    "stops: anyone who can open the site can read; people added to the site can add and change; only editors can delete.",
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
  schemaValidator(schema)(data, new Work(1_000_000));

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
    { anyOf: Array.from({ length: 90 }, () => ({ pattern: "(\\d|a){300}" })) },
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
    "^\u{1F600}?$",
  ];
  const alphabet = ["", "a", "b", "c", "d", "1", "É", "\u{1F600}", ".", "\n"];
  const texts = alphabet.flatMap((x) => alphabet.flatMap((y) => alphabet.map((z) => x + y + z)));
  texts.push("2027-01-15", "12:30", "12:3", "abcdbcd");
  for (const pattern of patterns) {
    const native = new RegExp(pattern, "u");
    const matches = schemaValidator({ pattern });
    expect([pattern, texts.filter((text) => !matches(text, new Work(1e6)).length)]).toEqual([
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
