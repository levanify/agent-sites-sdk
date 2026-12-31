import { fileURLToPath } from "node:url";
import { checkContract, checkTools } from "@agent-kit/product/check";
import { expect, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { ann, setup } from "./mcp-support.ts";

/** Kit, panels in old chats and agents with an old list of tools all know the tools as they were released. */
test("the tools stay compatible with those that were released", async () => {
  const { connect } = await setup();
  const { client } = await connect(ann);
  const { tools } = await client.listTools();
  const { resources } = await client.listResources();
  checkContract(fileURLToPath(new URL("./kit-contract.json", import.meta.url)), {
    tools,
    resources,
  });
});

test("every word of the list of tools is as it was released", async () => {
  const { connect } = await setup();
  const { client } = await connect(ann);
  const { tools } = await client.listTools();
  checkTools(fileURLToPath(new URL("./tools.json", import.meta.url)), tools);
});

test("agents are told which release they talk to", async () => {
  const { connect } = await setup();
  const { client } = await connect(ann);
  expect(client.getServerVersion()).toMatchObject({
    name: "agent-sites",
    version: packageJson.version,
  });
});
