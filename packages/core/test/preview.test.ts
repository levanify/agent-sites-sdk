import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { expect, it } from "vitest";
import { preview, VIEW } from "../build.ts";
import { joinModules } from "../src/mcp/preview/modules.ts";
import { ann, bob, setup } from "./mcp-support.ts";

it("the scripts for browsers are those that the sources make", () => {
  expect(readFileSync(VIEW, "utf8")).toBe(preview());
});

/** What the modules of a page say with `log`, and what they throw. */
async function run(files: Record<string, string>, entries = ["app.js"]) {
  const said: unknown[] = [];
  const scope = createContext({
    log: (value: unknown) => said.push(value),
    reportError: (error: Error) => said.push(error.message),
  });
  for (const script of joinModules(entries, new Map(), (path) => files[path]))
    try {
      await runInContext(script, scope);
    } catch (error) {
      said.push((error as Error).name);
    }
  return said;
}

it("joins modules with every kind of import and export", async () => {
  const files = {
    "app.js": `import first, { two as second, odd } from "./lib/a.js";
      import * as all from "/lib/b.js";
      import /* why */ { deep } from "./lib/index.js"; // { from }
      import "./side.js";
      log([first(), second, odd, all.b, all.default, Object.keys(all).sort().join(), deep]);
      const { late } = await import("./lib/late.js");
      log([late, import.meta.url]);
      log("import { x } from './not-an-import.js'");`,
    "lib/a.js": `export default function first() { return "first" + two; }
      export const one = 1, two = 2; const c = "odd"; export { c as odd };`,
    "lib/b.js": "export let b = 1; b++; export default class {}; export async function go() {}",
    "lib/index.js": `export * from "./b.js"; export { b as deep } from "../lib/b.js";
      export * as inner from "./a.js";`,
    "lib/late.js": "export const late = 'late';",
    "side.js": "log(this === undefined ? 'side' : 'sloppy')",
  };
  const said = await run(files);
  expect(said[0]).toBe("side");
  expect(said[1]).toEqual(["first2", 2, "odd", 2, expect.any(Function), "b,default,go", 2]);
  expect(said[2]).toEqual(["late", "/app.js"]);
  expect(said).toHaveLength(4);
});

it("a module runs once, circles end, and what cannot run says so without stopping the rest", async () => {
  expect(
    await run(
      {
        "a.js": `import { b } from "./b.js"; log("a" + b()); export const a = () => "A";`,
        "b.js": `import * as other from "./a.js"; log("b"); export function b() { return typeof other; }`,
        "broken.js": "const = ;",
        "far.js": `import x from "https://cdn.example/x.js";`,
        "bare.js": `import React from "react";`,
        "last.js": `import "./b.js"; log("last");`,
      },
      ["a.js", "broken.js", "far.js", "bare.js", "last.js"],
    ),
  ).toEqual([
    "SyntaxError",
    "b",
    "aobject",
    "The preview cannot load broken.js",
    "The preview cannot load https://cdn.example/x.js",
    "The preview cannot load react",
    "last",
  ]);
});

const files = [
  { path: "index.html", content: "<h1>Trip</h1><script type=module src=app.js></script>" },
  { path: "days/index.html", content: "<h1>Days</h1>" },
  { path: "app.js", content: "import '/_sites/client.js'" },
  { path: "dot.png", content: "iVBORw0KGgo=", encoding: "base64" },
  {
    path: "site.json",
    content: JSON.stringify({
      format: 1,
      name: "Trip",
      collections: {
        stops: { access: { read: "anyone", create: "anyone" } },
        costs: { access: { read: "editor" } },
      },
    }),
  },
];

it("shows a site in chats that can, and gives the address to others", async () => {
  const { connect } = await setup();
  const { client, ok, call } = await connect(ann);
  await ok("create_site", { name: "Trip", files });
  const shown = await ok("preview_site", { site: "trip", page: "/days/" });
  expect(shown.data).toMatchObject({ version: 1, page: "/days/" });
  expect(shown.text).toContain("http://trip--draft.localhost:8787");
  // Agents repeated the address below a preview that has a button for it.
  expect(shown.text).toMatch(
    /with a button that opens the site, so do not repeat the address\. Other/,
  );
  expect((await call("preview_site", { site: "trip", page: "/nowhere" })).text).toContain(
    "no page at /nowhere",
  );

  const { tools } = await client.listTools();
  const uiOf = (name: string) =>
    tools.find((tool) => tool.name === name)?._meta?.ui as { resourceUri: string };
  expect(uiOf("load_preview")).toMatchObject({ visibility: ["app"] });
  const { contents } = await client.readResource({ uri: uiOf("preview_site").resourceUri });
  // Chats keep a page by its address, so another page needs another address.
  const [page] = contents as { text: string }[];
  const hash = createHash("sha256")
    .update(page?.text ?? "")
    .digest("hex");
  expect(uiOf("preview_site").resourceUri).toContain(hash.slice(0, 12));
  expect(contents).toMatchObject([
    { mimeType: "text/html;profile=mcp-app", text: expect.stringContaining("<!doctype html>") },
  ]);
});

it("a chat that kept the address of an earlier preview can still open it", async () => {
  const { connect } = await setup();
  const { client } = await connect(ann);
  const { resources } = await client.listResources();
  expect(resources).toHaveLength(1);
  const now = await client.readResource({ uri: resources[0]?.uri ?? "" });
  // As 0.2 and 0.4 had it.
  for (const uri of ["ui://agent-sites/preview", "ui://agent-sites/preview-a62be325e9c8.html"]) {
    const { contents } = await client.readResource({ uri });
    expect(contents).toEqual(now.contents.map((page) => ({ ...page, uri })));
  }
  await expect(client.readResource({ uri: "ui://agent-sites/other" })).rejects.toThrow();
});

it("the preview gets the files without site.json, and data under the site's rules", async () => {
  const { connect, visitorWrites } = await setup();
  const { ok, call } = await connect(ann);
  const { data: site } = await ok("create_site", { name: "Trip", files });
  await visitorWrites(site.id, "stops", [{ title: "Palace" }]);
  const { data } = await ok("load_preview", { site: site.id });
  expect(Object.keys(data.files).sort()).toEqual(
    ["_sites/client.js", "app.js", "days/index.html", "dot.png", "index.html"].sort(),
  );
  expect(data.files["dot.png"]).toEqual({ type: "image/png", base64: "iVBORw0KGgo=" });
  expect(data.too_large).toEqual([]);
  // Some chats hand the preview only the text of an answer.
  expect(JSON.parse((await ok("load_preview", { site: site.id })).text)).toEqual(data);

  const read = async (path: string, who = call) => {
    const answer = await who("load_preview", { site: site.id, path });
    return answer.isError ? answer.text : [answer.data.status, JSON.parse(answer.data.body)];
  };
  expect(await read("/_sites/data/stops")).toMatchObject([200, { total: 1 }]);
  expect(await read("/_sites/me")).toEqual([200, { signedIn: true, name: "ann", role: "owner" }]);
  expect(await read("/_sites/data/stops/nothing")).toMatchObject([
    404,
    { error: { code: "not_found" } },
  ]);
  expect(await read("/_sites/signin")).toMatchObject([404, {}]);
  // Paths are resolved first, so this one is not under /_sites/data either.
  expect(await read("/_sites/data/../../site.json")).toMatchObject([404, {}]);

  const stranger = (await connect(bob)).call;
  expect(await read("/_sites/data/stops", stranger)).toContain("not_found");
  await ok("publish_site", { site: site.id, version: 1 });
  expect((await stranger("load_preview", { site: site.id })).isError).toBe(true);
});

it("leaves out the largest files when a site is too big to send through a chat", async () => {
  const { connect } = await setup();
  const { ok } = await connect(ann);
  const image = (megabytes: number) => ({
    content: btoa("\0".repeat(megabytes * 1024 * 1024)),
    encoding: "base64",
  });
  await ok("create_site", {
    name: "Photos",
    files: [
      { path: "index.html", content: "<h1>Photos</h1>" },
      { path: "a.jpg", ...image(2) },
      { path: "b.jpg", ...image(4) },
      { path: "c.jpg", ...image(2) },
    ],
  });
  const { data } = await ok("load_preview", { site: "photos" });
  expect(data.too_large.sort()).toEqual(["b.jpg", "c.jpg"]);
  expect(Object.keys(data.files)).toContain("a.jpg");
});
