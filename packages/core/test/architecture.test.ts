/** Who may import whom, and who may change what. Each rule is also shown to notice a violation. */
import { readFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { MIGRATIONS } from "../src/db/schema.ts";

type Files = Map<string, string>;
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** What each package may use of the others. Anything else would tie it to one cloud or one host. */
const MAY_IMPORT: Record<string, string[]> = {
  "packages/format": [],
  "packages/client": [],
  "packages/core": ["@agent-sites/format", "@agent-sites/format/paths", "@agent-sites/client"],
  "packages/cli": ["@agent-sites/format", "@agent-sites/core/guide"],
  "targets/node": ["@agent-sites/core"],
  "targets/cloudflare": ["@agent-sites/core"],
};

const SRC = "packages/core/src/";
/** Purging is the one thing that touches what others own, to delete all of it. */
const PURGE = "sites/trash.ts";
/** Where the rows of each table are written. Everybody else asks the service that is there. */
const WRITTEN_IN: Record<string, string[]> = {
  sites: ["sites/index.ts", "sites/versions.ts", PURGE],
  shares: ["sites/index.ts", "sites/shares.ts", PURGE],
  site_sessions: ["sessions.ts", PURGE],
  versions: ["sites/versions.ts", PURGE],
  unsaved_files: ["sites/versions.ts", PURGE],
  publish_reviews: ["sites/versions.ts"],
  approved_hosts: ["sites/shares.ts", PURGE],
  secrets: ["sources/secrets.ts", PURGE],
  sources: ["sources/index.ts", "sources/store.ts", "sources/secrets.ts", PURGE],
  transfers: ["sites/transfer.ts", PURGE],
  activity: ["sites/activity.ts", PURGE],
  documents: ["data/index.ts", "data/documents.ts", "data/write.ts", "data/import.ts"],
  document_fields: ["data/index.ts", "data/documents.ts", "data/import.ts"],
  collections: ["data/index.ts", "data/documents.ts"],
  write_limits: ["data/index.ts", "data/limits.ts"],
  migrations: ["db/schema.ts"],
  guards: ["db/sql.ts"],
};

/** What only one file may do, so that nobody goes around its checks. */
const ONLY_IN: [what: RegExp, where: string[], why: string][] = [
  [/\broleFrom\(/, [`${SRC}actors.ts`], "Ask roleIn or sites.get for a role."],
  [/\baction\(\{/, [`${SRC}mcp/tool.ts`], "Make tools with tool(), which checks the scope."],
  [
    /\bpeople\.record\(/,
    [`${SRC}mcp/index.ts`, `${SRC}http/index.ts`],
    "tool() and importSite() report each call once.",
  ],
];

function problemsOf(files: Files): string[] {
  const problems: string[] = [];
  for (const [path, text] of files) {
    const home = path.split("/").slice(0, 2).join("/");
    for (const [, from = ""] of text.matchAll(/(?:from|import)\s*\(?\s*"([^"\n]+)"/g)) {
      const own = MAY_IMPORT[home] ?? [];
      const inWorkspace = from.startsWith("@agent-sites/");
      if (inWorkspace && !own.includes(from)) problems.push(`${path} may not import ${from}`);
      const target = from.startsWith(".") && join(path, "..", from);
      if (target && !target.startsWith(`${home}/`))
        problems.push(`${path} may not reach into another package: ${from}`);
      if (target && /\/tests?\//.test(target))
        problems.push(`${path} may not import a test: ${from}`);
    }
    for (const [, table = ""] of text.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM) ([a-z_]+)\b/g))
      if (!WRITTEN_IN[table]?.some((owner) => path === SRC + owner))
        problems.push(`${path} may not write to the table ${table}`);
    for (const [what, where, why] of ONLY_IN)
      if (what.test(text) && !where.includes(path)) problems.push(`${path}: ${why}`);
  }
  return problems;
}

async function sources(): Promise<Files> {
  const files: Files = new Map();
  for await (const path of glob("{packages,targets}/*/src/**/*.{ts,tsx}", { cwd: ROOT }))
    if (!/\/generated\//.test(path)) files.set(path, readFileSync(join(ROOT, path), "utf8"));
  return files;
}

test("packages import only what they may, and each table and permission has one owner", async () => {
  const files = await sources();
  expect(files.size).toBeGreaterThan(80);
  expect(problemsOf(files)).toEqual([]);
});

test("every table has an owner", () => {
  const made = Object.values(MIGRATIONS)
    .flat(2)
    .flatMap((step) => /^CREATE TABLE (\w+)/.exec(step)?.[1] ?? []);
  expect([...new Set(made), "migrations"].sort()).toEqual(Object.keys(WRITTEN_IN).sort());
});

test.each([
  ["targets/node/src/x.ts", 'import { sitePage } from "../../../packages/core/src/x.ts";'],
  ["packages/format/src/x.ts", 'import { createPlatform } from "@agent-sites/core";'],
  ["packages/core/src/x.ts", 'const { x } = await import("@agent-sites/cli");'],
  ["packages/core/src/x.ts", 'import { crowd } from "../test/crowd.ts";'],
  ["packages/core/src/mcp/x.ts", "sql`UPDATE sites SET live_version = 1`"],
  ["packages/core/src/console/x.ts", "sql`INSERT INTO shares VALUES (1)`"],
  ["packages/core/src/sites/x.ts", "sql`DELETE FROM documents`"],
  ["packages/core/src/sites/x.ts", "sql`INSERT INTO new_table VALUES (1)`"],
  ["packages/core/src/http/x.ts", "roleFrom(site.shares, identity)"],
  ["packages/core/src/mcp/tools/x.ts", 'action({ name: "x" })'],
  ["packages/core/src/mcp/tools/x.ts", "context.people.record(agent, done)"],
])("%s with %s is a problem", (path, text) => {
  expect(problemsOf(new Map([[path, text]]))).toHaveLength(1);
});
