import { describe, expect, test } from "vitest";
import { ann, setup } from "./sites-support.ts";

/** Commits `content` as a.txt, then applies `edits` to it. */
async function edit(content: string, edits: { oldText: string; newText: string }[]) {
  const { sites, newSite } = await setup();
  const { id } = await newSite();
  const commit = (baseVersion: number, change: { content: string } | { edits: typeof edits }) =>
    sites.commit(ann, id, { baseVersion, changes: [{ path: "a.txt", ...change }], message: "" });
  await commit(1, { content });
  const { files } = await commit(2, { edits });
  const entry = files["a.txt"];
  return entry && new TextDecoder().decode(await sites.unchecked.readFile(id, entry));
}

describe("an edit takes time in proportion to the file, whatever the text", () => {
  const n = 200_000;
  const a = "a".repeat(n);

  test("text that matches almost everywhere", async () => {
    await expect(edit(a + a, [{ oldText: a, newText: "" }])).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/found 2 times or more.*Add the lines/),
    });
  }, 5_000);

  test("text that nearly matches almost everywhere", async () => {
    const oldText = `${a}b${a}`;
    await expect(edit(a + a + a, [{ oldText, newText: "" }])).rejects.toMatchObject({
      code: "invalid",
      message: expect.stringMatching(/found 0 times/),
    });
    expect(await edit(`${a}${oldText}c`, [{ oldText, newText: "x" }])).toBe(`${a}xc`);
  }, 5_000);

  test("many edits to a large file are refused, and many to an ordinary one are not", async () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `line ${i};\n`).join("");
    const edits = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ oldText: `line ${i};`, newText: `new ${i};` }));
    await expect(edit(lines(500_000), edits(2_000))).rejects.toMatchObject({
      code: "limit",
      message: expect.stringMatching(/whole content/),
    });
    expect(await edit(lines(1_000), edits(1_000))).toBe(lines(1_000).replaceAll("line", "new"));
    // The work allowed before the refusal takes seconds; without a limit it would be minutes.
  }, 60_000);
});

test("finds one match wherever it is, and overlapping ones count as two", async () => {
  const one = (content: string, oldText: string) => edit(content, [{ oldText, newText: "-" }]);
  expect(await one("abcabd", "abd")).toBe("abc-");
  expect(await one("aabaabaaab", "aaab")).toBe("aabaab-");
  expect(await one("xaab", "aab")).toBe("x-");
  expect(await one("日本語", "日本語")).toBe("-");
  await expect(one("ababa", "aba")).rejects.toMatchObject({ code: "invalid" });
  await expect(one("ab", "abc")).rejects.toMatchObject({ code: "invalid" });
});
