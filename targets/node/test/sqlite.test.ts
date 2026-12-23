import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conformance } from "@agent-sites/core/testing";
import { fileBlobs } from "../src/blobs/files.ts";
import { sqliteHarness } from "./support.ts";

conformance("SQLite and a folder", async () => {
  const folder = await mkdtemp(join(tmpdir(), "agent-sites-blobs-"));
  const harness = await sqliteHarness(fileBlobs(folder));
  return {
    ...harness,
    async close() {
      await harness.close();
      await rm(folder, { recursive: true });
    },
  };
});
