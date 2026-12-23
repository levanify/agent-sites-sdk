import { gunzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { type Files, pack, unpack } from "../src/archive.ts";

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
