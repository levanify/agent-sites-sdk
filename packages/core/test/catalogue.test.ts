/** `catalogue.json` has everything that others use, and nothing else. The names come from the code. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as format from "@agent-sites/format";
import { expect, test } from "vitest";
import catalogue from "../../../catalogue.json" with { type: "json" };
import * as client from "../../client/src/client.ts";
import * as core from "../src/index.ts";
import { ann, setup } from "./mcp-support.ts";

const functionsOf = (from: string, exported: object) =>
  Object.entries(exported).flatMap(([name, value]) =>
    typeof value === "function" ? `${from} ${name}` : [],
  );

test("the catalogue has every tool, and every panel that a tool opens", async () => {
  const { connect } = await setup();
  const { client: agent } = await connect(ann);
  const { tools } = await agent.listTools();
  expect(Object.keys(catalogue.tools).sort()).toEqual(tools.map(({ name }) => name).sort());
  const opening = tools.filter(({ _meta }) => {
    const ui = _meta?.ui as { visibility?: string[] } | undefined;
    return ui?.visibility?.includes("model");
  });
  expect(Object.keys(catalogue.panels)).toEqual(opening.map(({ name }) => name));
});

test("the catalogue has every exported function", () => {
  expect(Object.keys(catalogue.functions).sort()).toEqual(
    [
      ...functionsOf("@agent-sites/format", format),
      ...functionsOf("@agent-sites/core", core),
      ...functionsOf("/_sites/client.js", client),
    ].sort(),
  );
});

test("the catalogue has every command", () => {
  const cli = fileURLToPath(new URL("../../cli/src/cli.ts", import.meta.url));
  const table = /const COMMANDS[^=]*= \{\n([\s\S]*?)\n\};/.exec(readFileSync(cli, "utf8"))?.[1];
  const names = [...(table ?? "").matchAll(/^ {2}(\w+): \{/gm)].map(([, name]) => name);
  expect(names.length).toBeGreaterThan(5);
  expect(Object.keys(catalogue.commands).sort()).toEqual(
    names.map((name) => `agent-sites ${name}`).sort(),
  );
});
