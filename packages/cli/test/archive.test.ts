import { gunzipSync, gzipSync } from "node:zlib";
import { Effect, Result } from "effect";
import { packTar } from "modern-tar";
import { describe, expect, test } from "vitest";
import { openArchive } from "../../core/test/promises.ts";
import * as archives from "../src/archive.ts";
import { asExport } from "../src/archive.ts";
import type { Archive, Files } from "../src/contents.ts";

const pack = (archive: Archive) => Effect.runPromise(archives.pack(archive));
const unpack = (bytes: Uint8Array) => Effect.runPromise(archives.unpack(bytes));

const encode = (text: string) => new TextEncoder().encode(text);
const files: Files = new Map([["site.json", encode('{"format":1,"name":"Big"}')]]);

test("a large collection travels in parts and arrives whole and in order", async () => {
  const lines = Array.from({ length: 90_000 }, (_, n) =>
    JSON.stringify({ id: `row-${n}`, data: { text: "x".repeat(100) } }),
  );
  const rows = Buffer.from(`${lines.join("\n")}\n`);
  expect(rows.length).toBeGreaterThan(8 * 1024 * 1024);
  const archive = await pack({ files, info: null, data: new Map([["rows", rows]]) });

  const names = gunzipSync(archive)
    .toString("latin1")
    .match(/data\/rows[.\d]*\.jsonl/g);
  expect(names).toEqual(["data/rows.jsonl", "data/rows.2.jsonl", "data/rows.3.jsonl"]);
  const { data } = await unpack(archive);
  expect([...data.keys()]).toEqual(["rows"]);
  expect(rows.equals(data.get("rows") as Uint8Array)).toBe(true);
});

test("an empty collection is kept, and a cut-off file is refused", async () => {
  const archive = await pack({ files, info: null, data: new Map([["rows", new Uint8Array()]]) });
  expect((await unpack(archive)).data.get("rows")).toHaveLength(0);
  await expect(unpack(archive.subarray(0, archive.length - 20))).rejects.toThrow("not a complete");
});

/** The server and this tool must agree on every archive: what one drops, the other loses. */
describe("read by the server and by this tool", () => {
  const tgz = async (paths: string[]) =>
    new Uint8Array(
      gzipSync(
        await packTar(
          paths.map((name) => ({ header: { name, size: 2, type: "file" as const }, body: "{}" })),
        ),
      ),
    );
  const base = ["archive.json", "files/site.json"];

  test.each<[string, string[], RegExp]>([
    ["a part in the middle is missing", ["data/a.jsonl", "data/a.3.jsonl"], /missing/],
    ["the first part is missing", ["data/a.2.jsonl"], /missing/],
    ["the first part has a number", ["data/a.1.jsonl"], /not a file of any collection/],
    ["a part's number starts with 0", ["data/a.jsonl", "data/a.02.jsonl"], /not a file of any/],
    ["a collection has an impossible name", ["data/x~y.jsonl"], /not a file of any collection/],
    ["a file is in no folder of an export", ["notes.txt"], /notes\.txt/],
    ["a file is there twice", ["data/a.jsonl", "data/a.jsonl"], /twice/],
  ])("both refuse an export where %s", async (_, extra, message) => {
    for (const top of ["", "trip/"]) {
      const archive = await tgz([...base, ...extra].map((path) => top + path));
      await expect(openArchive(archive)).rejects.toThrow(message);
      await expect(unpack(archive)).rejects.toThrow(message);
    }
  });

  test("this tool refuses the same in an unpacked export", () => {
    const folder = [...base, "data/a.jsonl", "data/a.3.jsonl"].map(
      (path) => [path, encode("{}")] as const,
    );
    expect(() => Result.getOrThrow(asExport(new Map(folder)))).toThrow("missing");
  });

  test.each<[string, string[], string[], string[]]>([
    ["an export", [...base, "data/a.2.jsonl", "data/a.jsonl"], ["site.json"], ["a"]],
    ["one in a folder", ["t/archive.json", "t/files/site.json"], ["site.json"], []],
    ["a viewer's download", ["archive.json", "files/index.html"], ["index.html"], []],
    [
      "an export that macOS and npm added to",
      ["._archive.json", ...base, "files/._site.json", ".DS_Store", "node_modules/x/a.js"],
      ["site.json"],
      [],
    ],
    [
      "a site with files named like an export's",
      ["site.json", "archive.json", "files/a.txt", "data/a.3.jsonl"],
      ["archive.json", "data/a.3.jsonl", "files/a.txt", "site.json"],
      [],
    ],
  ])("both find the same in %s", async (_, paths, files, collections) => {
    const archive = await tgz(paths);
    const server = await openArchive(archive);
    expect([[...server.files.keys()].sort(), [...server.collections.keys()]]).toEqual([
      files,
      collections,
    ]);
    const here = await unpack(archive);
    expect([[...here.files.keys()].sort(), [...here.data.keys()]]).toEqual([files, collections]);
  });
});
