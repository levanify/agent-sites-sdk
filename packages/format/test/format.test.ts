import { expect, test } from "vitest";
import { describeAccess, type Manifest, parseManifest, pathProblem } from "../src/index.ts";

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

test.each(["/a", "a/", "a//b", "../a", "a/./b", "a\\b", "_sites/x", "", "a\0b"])(
  "refuses the path %j",
  (path) => expect(pathProblem(path)).not.toBeNull(),
);
test.each(["index.html", "a/b.js", "行程/第一天.html", "_sitesx/a"])(
  "accepts the path %j",
  (path) => expect(pathProblem(path)).toBeNull(),
);
