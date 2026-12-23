/**
 * Writes `plugin/` and both marketplace files. Run it after changing packages/cli/plugin or
 * packages/core/src/mcp/guide.ts:
 *
 *   node scripts/build-plugin.ts [https://your-server]
 */
import { fileURLToPath } from "node:url";
import { pluginFiles, writePlugin } from "../packages/cli/src/plugin.ts";

const files = await pluginFiles(process.argv[2] ?? "http://localhost:8787");
await writePlugin(fileURLToPath(new URL("..", import.meta.url)), files);
console.log([...files.keys()].join("\n"));
