import { CLIENT_JS } from "@agent-sites/client";
import { parseManifest, type Source } from "@agent-sites/format";
import { expect, test } from "vitest";
import { GUIDE, INSTRUCTIONS } from "../src/mcp/guide.ts";
import { STARTERS } from "../src/mcp/starters.ts";
import { mapRows, mapSnapshot } from "../src/sources/map.ts";
import { scheduleProblem } from "../src/sources/schedule.ts";
import { setup } from "./mcp-support.ts";

const everything = Object.values(GUIDE).join("\n");
const fences = (text: string, label: string) =>
  [...text.matchAll(/```(.*)\n([\s\S]*?)```/g)]
    .filter(([, name]) => name === label)
    .map(([, , body]) => body as string);

const parsed = (text: string) => {
  const result = parseManifest(text);
  if (!result.ok) throw new Error(result.problems.join("\n"));
  return result.manifest;
};

test("every example manifest is valid, schedules included", () => {
  const examples = fences(everything, "json site.json").map(parsed);
  expect(examples).toHaveLength(7);
  for (const source of examples.flatMap((manifest) => Object.values(manifest.sources)))
    expect(scheduleProblem(source)).toBeNull();
});

test("the source examples store what the guide says they store", async () => {
  const [rows, columns] = fences(GUIDE.sources, "json site.json").map(parsed);
  const quake = { id: "us7000", properties: { place: "Ridge", mag: 5.1, time: 1798036702906 } };
  const { documents } = await mapRows(rows?.sources.usgs as Source, { features: [quake] });
  expect([...documents]).toEqual([
    ["us7000", { place: "Ridge", magnitude: 5.1, time: 1798036702906 }],
  ]);
  expect(columns?.sources.forecast?.mode).toBe("snapshot");
  const snapshot = mapSnapshot({ daily: { time: [] } }, new Date(0)).get("latest");
  expect(snapshot).toEqual({
    value: { daily: { time: [] } },
    fetchedAt: new Date(0).toISOString(),
  });
});

test("the guide only names library functions that exist, and all of them", async () => {
  const library = await import(`data:text/javascript,${encodeURIComponent(CLIENT_JS)}`);
  const methods = Object.keys(library.collection("stops"));
  const documented = [...GUIDE.client.matchAll(/^\| `(?:await )?(?:stops\.)?(\w+)\(/gm)];
  expect(documented.map(([, name]) => name).sort()).toEqual([...methods, "batch", "me"].sort());
});

test("instructions fit, and both starters are complete and small", async () => {
  expect(INSTRUCTIONS.length).toBeLessThan(1500);
  for (const files of [STARTERS.blank("A"), STARTERS.tracker("A")]) {
    parsed(files["site.json"] as string);
    expect(files["index.html"]).toContain("<title>A</title>");
  }
  const lines = Object.values(STARTERS.tracker("A")).join("").split("\n");
  expect(lines.length).toBeLessThan(250);
});

test("get_guide starts with how to start", async () => {
  const { connect } = await setup();
  const { ok } = await connect({
    kind: "user",
    userId: "u",
    name: "Ann",
    email: "a@example.com",
    guest: false,
  });
  expect((await ok("get_guide")).data).toEqual({ topic: "start", markdown: GUIDE.start });
  expect((await ok("get_guide", { topic: "sources" })).text).toBe(GUIDE.sources);
});
