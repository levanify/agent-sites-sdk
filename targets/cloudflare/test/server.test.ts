import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { journey } from "@agent-sites/core/testing";
import { afterAll } from "vitest";

const folder = await mkdtemp(join(tmpdir(), "agent-sites-worker-"));
afterAll(() => rm(folder, { recursive: true, force: true }));

journey("The Worker, in wrangler dev", async () => {
  const ownerKey = "an-owner-key-for-this-test-only";
  const masterKey = btoa("a master key for this test only!");
  await writeFile(
    join(folder, "keys.json"),
    JSON.stringify({ MASTER_KEY: masterKey, OWNER_KEY: ownerKey }),
  );
  return {
    command: process.execPath,
    args: ["dev.mjs"],
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: {
      DATA_DIR: folder,
      PATH: `${fileURLToPath(new URL("../node_modules/.bin", import.meta.url))}:${process.env.PATH}`,
      WRANGLER_SEND_METRICS: "false",
    },
    ownerKey,
  };
});
