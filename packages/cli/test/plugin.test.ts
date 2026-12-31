import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { expect, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import * as commands from "../src/commands.ts";
import { pluginFiles } from "../src/plugin.ts";

const plugin = (address: string, folder: string) =>
  Effect.runPromise(commands.plugin(address, folder));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const parse = async (folder: string, path: string) =>
  JSON.parse(await readFile(join(folder, path), "utf8")) as Record<string, unknown>;

async function expectOnePlugin(folder: string, url: string, marketplace: string) {
  const [open, claude, openMcp, claudeMcp, antigravity, claudeShop, openShop] = await Promise.all(
    [
      "plugin/plugin.json",
      "plugin/.claude-plugin/plugin.json",
      "plugin/mcp.json",
      "plugin/.mcp.json",
      "plugin/mcp_config.json",
      ".claude-plugin/marketplace.json",
      ".agents/plugins/marketplace.json",
    ].map((path) => parse(folder, path)),
  );
  for (const manifest of [open, claude])
    expect(manifest).toMatchObject({ name: "agent-sites", version: packageJson.version });
  expect(claude?.description).toBe(open?.description);
  expect(openMcp?.mcpServers).toEqual({ "agent-sites": { type: "streamable-http", url } });
  expect(claudeMcp?.mcpServers).toEqual({ "agent-sites": { type: "http", url } });
  expect(antigravity?.mcpServers).toEqual({ "agent-sites": { serverUrl: url } });
  expect(claudeShop).toMatchObject({
    name: marketplace,
    plugins: [{ name: "agent-sites", source: "./plugin" }],
  });
  expect(openShop).toMatchObject({
    name: marketplace,
    plugins: [{ name: "agent-sites", source: { path: "./plugin" } }],
  });
}

test("the checked-in plugin is what the script writes", async () => {
  const files = await Effect.runPromise(pluginFiles("http://localhost:8787"));
  for (const [path, content] of files)
    expect(await readFile(join(ROOT, path), "utf8"), `${path}: run scripts/build-plugin.ts`).toBe(
      typeof content === "string" ? content : new TextDecoder().decode(content),
    );
  const entries = await readdir(join(ROOT, "plugin"), { recursive: true, withFileTypes: true });
  const written = entries.filter((entry) => entry.isFile() && entry.name !== ".DS_Store");
  expect(written).toHaveLength(
    [...files.keys()].filter((path) => path.startsWith("plugin/")).length,
  );
  await expectOnePlugin(ROOT, "http://localhost:8787/mcp", "agent-sites");
});

test("each skill has a name and description every client accepts, and its links resolve", async () => {
  for (const name of ["build-site", "edit-site"]) {
    const folder = join(ROOT, "plugin/skills", name);
    const text = await readFile(join(folder, "SKILL.md"), "utf8");
    const [, header = ""] = /^---\n([\s\S]*?)\n---\n/.exec(text) ?? [];
    expect(header).toMatch(new RegExp(`^name: ${name}$`, "m"));
    const description = /^description: (.+)$/m.exec(header)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(100);
    expect(description.length).toBeLessThanOrEqual(1024);
    // ": " inside an unquoted YAML value ends it.
    expect(description).not.toMatch(/: |\s#/);
    for (const [, path = ""] of text.matchAll(/\]\((references\/[^)]+)\)/g))
      expect((await readFile(join(folder, path), "utf8")).length).toBeGreaterThan(500);
  }
});

test("a plugin for another server carries its address and its own marketplace name", async () => {
  const folder = await mkdtemp(join(tmpdir(), "agent-sites-plugin-"));
  try {
    await plugin("https://sites.example.com/mcp", folder);
    await expectOnePlugin(folder, "https://sites.example.com/mcp", "agent-sites-sites-example-com");
    // Again over its own output is fine; over anything else is not.
    await plugin("https://sites.example.com", folder);
    await expect(plugin("https://sites.example.com", join(ROOT, "docs"))).rejects.toThrow(
      "already has other files",
    );
    await expect(plugin("http://sites.example.com", folder)).rejects.toThrow("https://");

    // What someone added is theirs.
    const added = {
      "plugin/skills/mine/SKILL.md": "my work",
      ".claude-plugin/marketplace.json": '{"plugins":[{"name":"agent-sites"},{"name":"mine"}]}',
    };
    for (const [path, text] of Object.entries(added)) {
      const before = await readFile(join(folder, path)).catch(() => null);
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), text);
      await expect(plugin("https://sites.example.com", folder)).rejects.toThrow(path);
      expect(await readFile(join(folder, path), "utf8")).toBe(text);
      if (before) await writeFile(join(folder, path), before);
      else await rm(join(folder, path));
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
