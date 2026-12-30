/** What holds for any site. `RUNS` sets how many are tried, and a failure prints the smallest one. */
import * as fc from "fast-check";
import { expect, test } from "vitest";
import {
  archiveLayout,
  dataPath,
  type Manifest,
  parseManifest,
  pathProblem,
  readStoredManifest,
} from "../src/index.ts";

const runs = { numRuns: Number(process.env.RUNS ?? 200) };
const one = <const T>(...from: T[]) => fc.constantFrom(...from);

const level = one("anyone", "signed-in", "viewer", "author", "editor", "owner");
const access = fc.record(
  { read: level, create: level, update: level, delete: level },
  { requiredKeys: [] },
);
const key = one("stops", "notes", "a", "Bad Name", "__proto__", "constructor");
/** Close to a real site.json, so that many are accepted and many are nearly right. */
const nearlyManifest = fc.record(
  {
    format: one(1, 1, 1, 2),
    name: fc.oneof(one("Trip"), fc.string()),
    description: fc.string(),
    collections: fc.dictionary(key, fc.record({ access }, { requiredKeys: [] }), { maxKeys: 3 }),
    hosts: fc.array(one("maps.example.com", "*", "x"), { maxLength: 2 }),
  },
  { requiredKeys: ["format", "name"] },
);

test("any text is a site.json or is refused with a reason, and never throws", async () => {
  const text = fc.oneof(
    fc.string(),
    fc.json(),
    nearlyManifest.map((site) => JSON.stringify(site)),
    one("", "null", "[]"),
  );
  await fc.assert(
    fc.property(text, (given) => {
      const result = parseManifest(given);
      if (!result.ok) expect(result.problems.length).toBeGreaterThan(0);
    }),
    runs,
  );
});

test("a site.json that was accepted reads the same after it was stored", async () => {
  let accepted = 0;
  await fc.assert(
    fc.property(nearlyManifest, (given) => {
      const result = parseManifest(JSON.stringify(given));
      if (!result.ok) return;
      accepted++;
      const stored: Manifest = readStoredManifest(JSON.stringify(result.manifest));
      expect(stored).toEqual(result.manifest);
      expect(parseManifest(JSON.stringify(stored))).toEqual(result);
    }),
    runs,
  );
  expect(accepted).toBeGreaterThan(runs.numRuns / 20);
});

const part = fc.oneof(one("a", "b", "..", ".", "", "_sites", "é", "index.html"), fc.string());
const path = fc.array(part, { maxLength: 4 }).map((parts) => parts.join("/"));

test("a path that is accepted stays inside the site", async () => {
  await fc.assert(
    fc.property(path, (given) => {
      if (pathProblem(given) !== null) return;
      const { href, origin } = new URL(
        given.split("/").map(encodeURIComponent).join("/"),
        "https://trip.example/",
      );
      expect(origin).toBe("https://trip.example");
      expect(decodeURIComponent(href.slice(origin.length + 1))).toBe(given);
      expect(href).not.toMatch(/^https:\/\/trip\.example\/_sites(\/|$)/);
    }),
    runs,
  );
});

test("an export says what each of its files is, in any order and with a folder around it", async () => {
  const file = one("a.html", "node_modules/x.js", "data/notes.jsonl", "archive.json");
  const exported = fc
    .record({
      files: fc.uniqueArray(file),
      parts: fc.dictionary(one("stops", "notes"), fc.integer({ min: 1, max: 12 })),
    })
    .map(({ files, parts }) => [
      ["archive.json", { kind: "info" }] as const,
      ...["site.json", ...files].map((path) => [`files/${path}`, { kind: "file", path }] as const),
      ...Object.entries(parts).flatMap(([collection, count]) =>
        Array.from({ length: count }, (_, index) => {
          const part = index + 1;
          return [dataPath(collection, part), { kind: "data", collection, part }] as const;
        }),
      ),
    ])
    .chain((all) => fc.shuffledSubarray(all, { minLength: all.length }));
  await fc.assert(
    fc.property(exported, one("", "trip-export/"), (all, folder) => {
      const layout = archiveLayout(all.map(([path]) => folder + path));
      if (!layout.ok) throw new Error(layout.problem);
      expect(layout.places).toEqual(new Map(all.map(([path, place]) => [folder + path, place])));
    }),
    runs,
  );
});
