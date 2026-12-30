import { fileURLToPath } from "node:url";
import { checkContract } from "@agent-kit/product/check";
import { test } from "vitest";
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
