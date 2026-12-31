import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ArchivedDocument,
  type Manifest,
  parseManifest,
  schemaValidator,
  Work,
} from "@agent-sites/format";
import { Effect, Result } from "effect";
import { beforeAll, expect, test } from "vitest";
import { findProblems } from "../src/checks.ts";
import { readFolder } from "../src/folder.ts";

const TRIP = fileURLToPath(new URL("../../../examples/china-trip", import.meta.url));
let manifest: Manifest;

beforeAll(async () => {
  const result = parseManifest(await readFile(join(TRIP, "files/site.json"), "utf8"));
  if (!result.ok) throw new Error(result.problems.join("\n"));
  manifest = result.manifest;
});

test("the seed data fits the schemas and the pages of the example", async () => {
  const rows = new Map<string, { id: string; data: Record<string, unknown> }[]>();
  for (const file of await readdir(join(TRIP, "data"))) {
    const collection = file.replace(".jsonl", "");
    const schema = manifest.collections[collection]?.schema;
    if (!schema) throw new Error(`${collection} has no schema`);
    const problems = schemaValidator(schema);
    const text = await readFile(join(TRIP, "data", file), "utf8");
    const documents = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as ArchivedDocument);
    for (const document of documents)
      expect(problems(document.data, new Work(1e7)), `${file} ${document.id}`).toEqual(
        Result.succeed([]),
      );
    expect(new Set(documents.map((document) => document.id)).size).toBe(documents.length);
    rows.set(collection, documents);
  }
  const days = new Set(rows.get("days")?.map(({ data }) => data.date));
  expect(days.size).toBe(10);
  for (const collection of ["stops", "bookings"])
    for (const { id, data } of rows.get(collection) ?? [])
      expect(days.has(data.date), `${id} is on ${data.date}`).toBe(true);
});

test("only editors see bookings, only editors change anything, and nothing loads from outside", async () => {
  expect(manifest.collections.bookings?.access.read).toBe("editor");
  for (const { access } of Object.values(manifest.collections))
    expect([access.create, access.update, access.delete]).toEqual(["editor", "editor", "editor"]);
  expect(manifest.hosts).toEqual([]);
  const { files } = await Effect.runPromise(readFolder(join(TRIP, "files")));
  expect(findProblems(files)).toEqual([]);
});
