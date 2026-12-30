/**
 * How much must an agent read and write to change a site that is already there? It costs time and
 * money, so a small change should stay small when the site is large.
 *
 * A script does nine jobs over MCP on sites of three sizes, the way the server's instructions and
 * the skill `edit-site` say. No model is needed: a real agent needs at least this much. After each
 * job every file is read back, and one that is not exactly as it should be ends the run.
 *
 * Counted once for each job: what the tools say about themselves, the guide, the answers and what
 * the agent sends. Not measured: whether an agent finds the right place, whether the page looks
 * right, and that a conversation reads the same text again with each step.
 *
 * It starts the built server, so `pnpm bench --against v0.4.0` works.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { BENCH_OUT, BENCH_VERSION, BENCH_MACHINE, PATH } = process.env;
if (!BENCH_OUT) throw new Error("Run it with `pnpm bench`");
/** Pages of a site, next to its home page, style sheet, script and site.json. */
const SIZES = { "4 pages": 4, "20 pages": 20, "80 pages": 80 };
const SITES = 12;
const WORDS =
  "tea cup leaf garden river stone paper lamp window market bridge quiet early green small warm".split(
    " ",
  );

/** The same seed gives the same sites. */
let seed = 11;
const roll = () => {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
};
const upTo = (most: number) => Math.floor(roll() * (most + 1));
const text = (count: number) =>
  Array.from({ length: count }, () => WORDS[upTo(WORDS.length - 1)]).join(" ");
const times = <T>(count: number, make: (at: number) => T) =>
  Array.from({ length: count }, (_, at) => make(at));

const PHONE = "+65 6123 0000";
const pathOf = (page: number) => `pages/page-${page}.html`;

function page(site: string, title: string, body: string[]): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${title}, ${site}</title>`,
    '    <link rel="stylesheet" href="/css/site.css" />',
    '    <script type="module" src="/js/app.js"></script>',
    "  </head>",
    "  <body>",
    '    <header class="top"><a href="/">Home</a></header>',
    `    <main><h1>${title}</h1>`,
    ...body.map((line) => `      ${line}`),
    "    </main>",
    `    <footer>Call us: ${PHONE}</footer>`,
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

function makeSite(name: string, pages: number) {
  const files = new Map<string, string>();
  const links = times(pages, (at) => `<li><a href="/${pathOf(at + 1)}">Page ${at + 1}</a></li>`);
  files.set(
    "index.html",
    page(name, "Welcome", [`<p>${text(20)}.</p>`, "<ul>", ...links, "</ul>"]),
  );
  for (const at of times(pages, (index) => index + 1)) {
    const body = times(12 + upTo(20), () => `<p>${text(10 + upTo(15))}.</p>`);
    files.set(pathOf(at), page(name, `Page ${at}`, body));
  }
  // What the first job looks for is on one page. Not on the first, which a later job copies.
  const open = pathOf(2 + upTo(pages - 2));
  files.set(
    open,
    read(files, open).replace("</main>", "  <p>On Sunday we open at 9.</p>\n    </main>"),
  );
  const rules = times(
    40,
    (at) => `.part-${at} {\n  color: var(--accent);\n  padding: ${upTo(40)}px;\n}\n`,
  );
  files.set(
    "css/site.css",
    `:root {\n  --accent: #0a5c43;\n  --paper: #fdfcf8;\n}\n\n${rules.join("\n")}`,
  );
  const functions = times(25, (at) =>
    [
      `export function step${at}(items) {`,
      `  // ${text(8)}`,
      "  let sum = 0;",
      `  for (const item of items) sum += item.price * ${1 + upTo(8)};`,
      `  return sum + ${at};`,
      "}",
      "",
    ].join("\n"),
  );
  files.set("js/app.js", functions.join("\n"));
  const properties = {
    name: { type: "string", maxLength: 80 },
    price: { type: "number", minimum: 0 },
  };
  const prices = {
    description: "What we sell.",
    access: { read: "anyone" },
    schema: {
      type: "object",
      required: ["name", "price"],
      additionalProperties: false,
      properties,
    },
  };
  const manifest = { format: 1, name, description: text(12), collections: { prices } };
  files.set("site.json", `${JSON.stringify(manifest, null, 2)}\n`);
  return files;
}

function read(files: ReadonlyMap<string, string>, path: string): string {
  const content = files.get(path);
  assert(content !== undefined, `There is no ${path}`);
  return content;
}

const folder = mkdtempSync(join(tmpdir(), "sites-bench-"));
const port = await new Promise<number>((found) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() => found(typeof address === "object" && address !== null ? address.port : 0));
  });
});
const app = `http://localhost:${port}`;
const OWNER_KEY = "only-for-this-benchmark-0000000000";
const server = spawn(process.execPath, [resolve("targets/node/dist/main.js")], {
  cwd: folder,
  env: { PATH, PORT: `${port}`, OWNER_KEY, DATA_DIR: folder },
  stdio: ["ignore", "pipe", "inherit"],
});

interface Site {
  readonly id: string;
  readonly draft_version: number;
  readonly live_version: number | null;
}
/** What the jobs use of each answer. The server says more. */
interface Answers {
  readonly list_sites: { readonly sites: readonly Site[] };
  readonly get_site: Site;
  readonly create_site: Site;
  readonly get_guide: object;
  readonly read_files: {
    readonly version: number;
    readonly files: readonly { path: string; start_line: number; content: string }[];
    readonly next_offset: number | null;
  };
  readonly edit_files: object;
  readonly publish_site: object;
  readonly query_data: {
    readonly documents: readonly { id: string; rev: number; data: { price?: unknown } }[];
  };
  readonly write_data: object;
}
type Tool = keyof Answers;
interface Result<Name extends Tool> {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
  readonly structuredContent: Answers[Name];
}
interface Listed {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: object;
  readonly _meta?: { readonly ui?: { readonly visibility?: readonly string[] } };
}
function first<T>(list: readonly T[]): T {
  const [one] = list;
  assert(one !== undefined, "The answer is empty");
  return one;
}
try {
  await new Promise<void>((ready, failed) => {
    server.stdout.once("data", () => ready());
    server.once("exit", (code) => failed(new Error(`The server ended with ${code}`)));
  });
  const signedIn = await fetch(`${app}/access/signin`, {
    method: "POST",
    headers: { origin: app },
    body: new URLSearchParams({ key: OWNER_KEY, return: "/" }),
    redirect: "manual",
  });
  const cookie = signedIn.headers
    .getSetCookie()
    .map((one) => one.split(";")[0])
    .join("; ");
  const connect = await (await fetch(`${app}/connect`, { headers: { cookie } })).text();
  const key = /\bme_[\w-]+/.exec(connect)?.[0];
  assert(key, "The page Connect shows no key");
  const rpc = async <Shape>(method: string, params: object): Promise<Shape> => {
    const response = await fetch(`${app}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    // Not checked with zod, which the root does not have: a wrong shape ends in a job that went wrong.
    const answer = (await response.json()) as { readonly result?: Shape };
    assert(answer.result, `${method} was not answered: ${response.status}`);
    return answer.result;
  };

  const { instructions } = await rpc<{ instructions: string }>("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "bench", version: "1" },
  });
  const listed = await rpc<{ tools: readonly Listed[] }>("tools/list", {});
  // A tool for the preview page only does not reach a model.
  const tools = listed.tools
    .filter(({ _meta }) => _meta?.ui?.visibility?.includes("model") ?? true)
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const said = instructions.length + JSON.stringify(tools).length;
  console.error(`${tools.length} tools and the instructions: ${said} characters`);

  /** Asks without counting, to set up a site and to check what a job did. */
  const look = async <Name extends Tool>(name: Name, args: object): Promise<Answers[Name]> => {
    const result = await rpc<Result<Name>>("tools/call", { name, arguments: args });
    assert(!result.isError, `${name}: ${first(result.content).text}`);
    return result.structuredContent;
  };
  let used = { guide: 0, read: 0, sent: 0, calls: 0 };
  /** One call of the agent. It reads the whole answer as text, also a refusal. */
  const ask = async <Name extends Tool>(name: Name, args: object): Promise<Result<Name>> => {
    const result = await rpc<Result<Name>>("tools/call", { name, arguments: args });
    used.calls++;
    used.sent += name.length + JSON.stringify(args).length;
    used[name === "get_guide" ? "guide" : "read"] += first(result.content).text.length;
    return result;
  };
  const use = async <Name extends Tool>(name: Name, args: object): Promise<Answers[Name]> => {
    const { isError, content, structuredContent } = await ask(name, args);
    assert(!isError, `${name}: ${first(content).text}`);
    return structuredContent;
  };

  /** Every file, exactly as it is stored. A long answer goes on in the next. */
  const stored = async (site: string): Promise<Map<string, string>> => {
    const lines = new Map<string, string[]>();
    for (let offset: number | null = 0; offset !== null; ) {
      const answer: Answers["read_files"] = await look("read_files", { site, offset });
      for (const { path, content } of answer.files)
        lines.set(path, [...(lines.get(path) ?? []), ...content.split("\n")]);
      offset = answer.next_offset;
    }
    return new Map([...lines].map(([path, list]) => [path, list.join("\n")]));
  };

  interface Open {
    readonly site: string;
    /** The newest version, as `get_site` just gave it. */
    readonly version: number;
    /** What the site should hold. A job writes here what it means to change. */
    readonly files: Map<string, string>;
    readonly pages: number;
  }
  /** One replacement in one file, on the site and in what it should hold. */
  const swap = ({ files }: Open, path: string, old_text: string, new_text: string) => {
    files.set(
      path,
      read(files, path).replace(old_text, () => new_text),
    );
    return { path, edits: [{ old_text, new_text }] };
  };
  const save = ({ site, version }: Open, message: string, ...changes: readonly object[]) =>
    use("edit_files", { site, base_version: version, message, changes });
  /** The instructions ask for "start" before a change, and the skill for "format" before site.json. */
  const guide = (topic = "start") => use("get_guide", { topic });

  // Going back comes last, because the others go on from the newest version.
  const jobs: Readonly<Record<string, (open: Open) => Promise<void>>> = {
    "change a sentence": async (open) => {
      await guide();
      const { files } = await use("read_files", { site: open.site, search: "Sunday" });
      const { path } = first(files);
      await save(open, "Open at 10 on Sunday", swap(open, path, "we open at 9", "we open at 10"));
    },
    "change a colour everywhere": async (open) => {
      await guide();
      const where = { site: open.site, paths: ["css/site.css"], search: "--accent:" };
      await use("read_files", where);
      const change = swap(open, "css/site.css", "--accent: #0a5c43;", "--accent: #8a2b2b;");
      await save(open, "A red accent", change);
    },
    "change a function": async (open) => {
      await guide();
      const where = { site: open.site, paths: ["js/app.js"] };
      const { files } = await use("read_files", { ...where, search: "function step12(" });
      // The search shows two lines around it, and the function is longer.
      const offset = first(files).start_line - 1;
      const whole = await use("read_files", { ...where, offset, limit: 10 });
      assert(first(whole.files).content.includes("return sum + 12;"));
      const change = swap(open, "js/app.js", "return sum + 12;", "return Math.round(sum) + 12;");
      await save(open, "Round the sum", change);
    },
    "change the phone number on every page": async (open) => {
      await guide();
      const { files } = await use("read_files", { site: open.site, search: PHONE });
      assert.equal(files.length, open.pages + 1);
      const changes = files.map(({ path }) => swap(open, path, PHONE, "+65 6999 0000"));
      await save(open, "The new phone number", ...changes);
    },
    "add a page": async (open) => {
      await guide();
      const like = pathOf(1);
      await use("read_files", { site: open.site, paths: ["index.html", like] });
      const path = "pages/visit.html";
      const content = read(open.files, like).replaceAll("Page 1", "Visit us");
      open.files.set(path, content);
      const link = '<li><a href="/pages/page-1.html">Page 1</a></li>';
      const added = `${link}\n      <li><a href="/${path}">Visit us</a></li>`;
      await save(
        open,
        "A page on how to find us",
        { path, content },
        swap(open, "index.html", link, added),
      );
    },
    "add a field to the data": async (open) => {
      await guide();
      await guide("format");
      await use("read_files", { site: open.site, paths: ["site.json"] });
      const before = '"price": {';
      const after = '"size": {\n            "type": "string"\n          },\n          "price": {';
      await save(open, "Prices can have a size", swap(open, "site.json", before, after));
    },
    "correct a price": async ({ site }) => {
      const where = { site, collection: "prices", where: { name: "Tea 17" } };
      const { documents } = await use("query_data", where);
      const { id, rev } = first(documents);
      const change = { op: "update", collection: "prices", id, rev, data: { price: 7.5 } };
      await use("write_data", { site, writes: [change] });
      assert.equal(first((await look("query_data", where)).documents).data.price, 7.5);
    },
    "change a sentence while somebody else saves": async (open) => {
      const { site, version } = open;
      await guide();
      const { files } = await use("read_files", { site, search: "Sunday" });
      const { path } = first(files);
      const theirs = swap(open, "css/site.css", "--paper: #fdfcf8;", "--paper: #ffffff;");
      const saved = { site, base_version: version, message: "White paper", changes: [theirs] };
      await look("edit_files", saved);
      const change = swap(open, path, "we open at 10", "we open at 11");
      const mine = { site, message: "Open at 11 on Sunday", changes: [change] };
      const refused = await ask("edit_files", { ...mine, base_version: version });
      assert(refused.isError, "The work of somebody else was overwritten");
      const again = await use("read_files", { site, version: version + 1, search: "Sunday" });
      await use("edit_files", { ...mine, base_version: again.version });
    },
    "go back to the version before": async ({ site, version }) => {
      const { live_version } = await use("get_site", { site });
      assert.equal(live_version, version);
      await use("publish_site", { site, version: version - 1 });
      assert.equal((await look("get_site", { site })).live_version, version - 1);
    },
  };
  const last = "go back to the version before";

  const cases = [];
  for (const [size, pages] of Object.entries(SIZES))
    for (const at of times(SITES, (index) => index + 1)) {
      const name = `Tea house ${pages} ${String(at).padStart(2, "0")}`;
      const files = makeSite(name, pages);
      const made = [...files].map(([path, content]) => ({ path, content }));
      const { id: site } = await look("create_site", { name, files: made });
      const writes = times(60, (index) => ({
        ...{ op: "create", collection: "prices" },
        data: { name: `Tea ${index}`, price: 1 + upTo(20) },
      }));
      await look("write_data", { site, writes });
      for (const [job, run] of Object.entries(jobs)) {
        if (job === last) {
          const { draft_version: version } = await look("get_site", { site });
          await look("publish_site", { site, version: version - 1 });
          await look("publish_site", { site, version });
        }
        used = { guide: 0, read: 0, sent: 0, calls: 0 };
        // Every conversation starts with finding the site and where it stands.
        const { sites } = await use("list_sites", { query: name });
        const { draft_version: version } =
          job === last ? first(sites) : await use("get_site", { site: first(sites).id });
        await run({ site, version, files, pages });
        cases.push({
          id: `${job}, ${size}, site ${at}`,
          group: `${job}, ${size}`,
          from: name,
          ...(at % 3 === 0 && { held: true }),
          values: { all: said + used.guide + used.read + used.sent, tools: said, ...used },
        });
        assert.deepEqual(await stored(site), files, `${job} on ${name}`);
      }
    }

  // The shared tool shows groups for the main metric only.
  for (const [group, own] of Map.groupBy(cases, (one) => one.group)) {
    const mean = (name: keyof typeof used) =>
      Math.round(own.reduce((sum, { values }) => sum + values[name], 0) / own.length);
    const [parts, calls] = [`guide ${mean("guide")}, reads ${mean("read")}`, mean("calls")];
    console.error(`${group}: ${parts}, sends ${mean("sent")}, ${calls} calls`);
  }
  const characters = { unit: "characters", better: "lower" };
  const result = {
    benchmark: "changes",
    form: "synthetic",
    question: "How much must an agent read and write to change a site?",
    data: { source: "evals/changes.ts", version: "1, seed 11", licence: "Apache-2.0" },
    subject: { name: "agent-sites-sdk", version: BENCH_VERSION },
    run: {
      command: "pnpm bench",
      machine: BENCH_MACHINE,
      at: new Date().toISOString(),
      model: null,
    },
    metrics: {
      all: characters,
      tools: characters,
      guide: characters,
      read: characters,
      sent: characters,
      calls: { unit: "calls", better: "lower" },
    },
    main: "all",
    cases,
  };
  writeFileSync(BENCH_OUT, JSON.stringify(result));
} finally {
  server.kill();
  rmSync(folder, { recursive: true, force: true });
}
