/**
 * The agent plugin: one description, written out once for every client's manifest format.
 * Used by scripts/build-plugin.ts for this repository and by `agent-sites plugin` for other servers.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { GUIDE } from "@agent-sites/core/guide";
import { Effect } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { serverOrigin } from "./config.ts";
import { ifThere, onDisk } from "./disk.ts";
import { failure } from "./errors.ts";
import { replaceFiles } from "./folder.ts";
import { isObject, parseObject } from "./json.ts";

/** Skills and logo. Beside both src/ and dist/, so the path holds in either. */
const SOURCE = fileURLToPath(new URL("../plugin/", import.meta.url));

const NAME = "agent-sites";
const TITLE = "Agent Sites";
const DESCRIPTION =
  "Build and edit small websites that keep their data and that any of your AI agents can open and change.";
const SHORT = "Sites any of your agents can edit";
const KEYWORDS = ["websites", "hosting", "publishing", "dashboards", "trackers", "mcp"];
const CATEGORY = "Productivity";
const AUTHOR = { name: "Agent Sites" };
const LICENSE = packageJson.license;
const VERSION = packageJson.version;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Path from the marketplace root -> content. The plugin itself is in `plugin/`. */
export const pluginFiles = Effect.fn("pluginFiles")(function* (
  server: string,
  marketplace: string = NAME,
) {
  const url = `${yield* Effect.fromResult(serverOrigin(server))}/mcp`;
  const about = { name: NAME, version: VERSION, description: DESCRIPTION, author: AUTHOR };
  const files = new Map<string, string | Uint8Array>([
    // Agent Plugins: ChatGPT, Codex, Antigravity, Grok Build, Copilot. Version 1.0.0 because Codex
    // 0.179 refuses to install a 1.1.0 package, and we use nothing that 1.1.0 added.
    [
      "plugin/plugin.json",
      json({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        ...about,
        license: LICENSE,
        keywords: KEYWORDS,
        extensions: {
          "com.openai": {
            interface: {
              displayName: TITLE,
              shortDescription: SHORT,
              longDescription: DESCRIPTION,
              developerName: AUTHOR.name,
              category: CATEGORY,
              capabilities: ["Read", "Write"],
              defaultPrompt: [
                "Make a trip planner I can share with my family.",
                "Update my site with the new dates.",
              ],
              composerIcon: "./assets/logo.png",
              logo: "./assets/logo.png",
            },
          },
        },
      }),
    ],
    [
      "plugin/mcp.json",
      json({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { [NAME]: { type: "streamable-http", url } },
      }),
    ],
    // Antigravity reads mcp.json only behind a flag for now, and this one always.
    ["plugin/mcp_config.json", json({ mcpServers: { [NAME]: { serverUrl: url } } })],
    // Claude
    [
      "plugin/.claude-plugin/plugin.json",
      json({ ...about, displayName: TITLE, license: LICENSE, keywords: KEYWORDS }),
    ],
    ["plugin/.mcp.json", json({ mcpServers: { [NAME]: { type: "http", url } } })],
    [
      ".claude-plugin/marketplace.json",
      json({
        name: marketplace,
        description: DESCRIPTION,
        owner: AUTHOR,
        plugins: [{ name: NAME, source: "./plugin", description: DESCRIPTION, category: CATEGORY }],
      }),
    ],
    [
      ".agents/plugins/marketplace.json",
      json({
        name: marketplace,
        interface: { displayName: TITLE },
        plugins: [
          {
            name: NAME,
            source: { source: "local", path: "./plugin" },
            policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
            category: CATEGORY,
          },
        ],
      }),
    ],
    ["plugin/README.md", readme(url, marketplace)],
  ]);
  const sources = yield* onDisk(() => readdir(SOURCE, { recursive: true, withFileTypes: true }));
  for (const entry of sources) {
    if (!entry.isFile() || entry.name === ".DS_Store") continue;
    const path = join(entry.parentPath, entry.name);
    const content = yield* onDisk(() => readFile(path));
    files.set(`plugin/${relative(SOURCE, path).replaceAll("\\", "/")}`, content);
  }
  for (const [topic, markdown] of Object.entries(GUIDE))
    files.set(`plugin/skills/build-site/references/${topic}.md`, markdown);
  return files;
});

const readme = (url: string, marketplace: string) => `# ${TITLE}

${DESCRIPTION}

This plugin adds two skills, \`build-site\` and \`edit-site\`, and connects to the server at
<${url}>. You sign in to that server when an agent first uses it.

Put this folder and the marketplace files beside it in a git repository, or use them from disk. In
the commands below, \`<source>\` is that repository (\`owner/repo\`) or the folder that contains
\`plugin/\`.

| Agent | Install |
| --- | --- |
| Claude Code | \`claude plugin marketplace add <source>\`, then \`claude plugin install ${NAME}@${marketplace}\` |
| Codex | \`codex plugin marketplace add <source>\`, then \`codex plugin add ${NAME}@${marketplace}\` |
| Antigravity | \`agy plugin install <source>/plugin\` |
| Anything else that speaks MCP | Add \`${url}\` as a remote MCP server |

These files are generated. Run \`agent-sites plugin <server> <folder>\` to make them again for
another server or a newer version.
`;

/** Over an earlier plugin of ours too, but not over anything that someone added to it. */
export const writePlugin = Effect.fn("writePlugin")(function* (
  folder: string,
  files: Map<string, string | Uint8Array>,
) {
  const present = yield* ifThere(() =>
    readdir(join(folder, "plugin"), { recursive: true, withFileTypes: true }),
  );
  const added = (present ?? [])
    .filter((entry) => !entry.isDirectory() && entry.name !== ".DS_Store")
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .filter((path) => !files.has(path));
  for (const path of files.keys())
    if (path.endsWith("/marketplace.json") && !(yield* listsOnlyUs(join(folder, path))))
      added.push(path);
  if (added.length)
    return yield* failure(
      "conflict",
      `These files in ${folder} are not ones this command would write, or have been added to:\n${added.map((path) => `  ${path}`).join("\n")}\nNothing was written. Move or delete them, or name another folder.`,
      { inTheWay: added },
    );
  yield* replaceFiles(folder, files, { ours: files.keys() });
});

const listsOnlyUs = Effect.fnUntraced(function* (path: string) {
  const text = yield* ifThere(() => readFile(path, "utf8"));
  if (text === null) return true;
  const plugins = parseObject(text)?.plugins;
  return (
    Array.isArray(plugins) &&
    plugins.length === 1 &&
    isObject(plugins[0]) &&
    plugins[0].name === NAME
  );
});
