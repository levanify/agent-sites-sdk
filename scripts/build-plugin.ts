/**
 * Writes `plugin/` and both marketplace files. Run it after changing packages/cli/plugin or
 * packages/core/src/mcp/guide.ts:
 *
 *   node scripts/build-plugin.ts [https://your-server]
 */
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { pluginFiles, writePlugin } from "../packages/cli/src/plugin.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const files = yield* pluginFiles(process.argv[2] ?? "http://localhost:8787");
    yield* writePlugin(fileURLToPath(new URL("..", import.meta.url)), files);
    console.log([...files.keys()].join("\n"));
  }),
);
