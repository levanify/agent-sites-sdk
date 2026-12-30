/** What each command does. They return what to show; cli.ts does the showing. */
import { readFile, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { type ArchivedDocument, MANIFEST_PATH, parseManifest } from "@agent-sites/format";
import {
  type Archive,
  asExport,
  checkSlug,
  countContents,
  exportOf,
  type Files,
  pack,
  plain,
  readInfo,
  unpack,
} from "./archive.ts";
import { describeFinding, type Finding, findProblems, hostingBindings } from "./checks.ts";
import { findServer, saveKey, serverOrigin } from "./config.ts";
import { pageTitle, toDocuments, wholePage, withCollection, withManifest } from "./convert.ts";
import { CliError, UsageError } from "./errors.ts";
import {
  changedSince,
  checkName,
  checkRoom,
  isHidden,
  kindOf,
  linkFile,
  needLink,
  readFolder,
  readLink,
  replaceFiles,
  sameFiles,
  sha256,
} from "./folder.ts";
import { pluginFiles, writePlugin } from "./plugin.ts";
import { type Imported, type Published, Server, type SiteInfo } from "./server.ts";

export interface Output {
  text: string;
  json: unknown;
}

const connect = async (wanted?: string) => new Server(await findServer(wanted));

const lines = (...parts: (string | false | undefined | string[])[]) =>
  parts
    .flat()
    .filter((part) => part !== false && part !== undefined)
    .join("\n");

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? "" : "s"}`;

export async function login(
  address: string,
  askKey: (origin: string) => Promise<string>,
): Promise<Output> {
  const origin = serverOrigin(address);
  const key = (await askKey(origin)).trim();
  if (!key) throw new UsageError("No key was given.");
  const { sites } = await new Server({ origin, key }).tool<{ sites: SiteInfo[] }>("list_sites");
  const path = await saveKey(origin, key);
  return {
    text: `Signed in to ${origin}. It can open ${count(sites.length, "site")}. The key is in ${path}, which only you can read.`,
    json: { server: origin, sites: sites.length },
  };
}

export async function list(options: { server?: string | undefined }): Promise<Output> {
  const server = await connect(options.server);
  const { sites } = await server.tool<{ sites: SiteInfo[] }>("list_sites");
  const width = Math.max(0, ...sites.map((site) => site.slug.length));
  const status = (site: SiteInfo) => {
    if (!site.live_version) return "draft only";
    return site.draft_version > site.live_version ? "live, newer draft" : "live";
  };
  return {
    text: sites.length
      ? lines(
          sites.map(
            (site) =>
              `${site.slug.padEnd(width)}  ${site.role.padEnd(6)}  ${site.visibility.padEnd(12)}  ${status(site).padEnd(17)}  ${site.url}`,
          ),
        )
      : `No sites on ${server.origin} yet. Make one with: agent-sites create <folder>`,
    json: { server: server.origin, sites },
  };
}

export async function pull(
  site: string,
  folder: string | undefined,
  options: { server?: string | undefined; data?: boolean | undefined },
): Promise<Output> {
  const known = folder ? await readLinkIfAny(folder) : null;
  const server = await connect(options.server ?? known?.server);
  return pullInto(server, await server.tool<SiteInfo>("get_site", { site }), folder, options.data);
}

const readLinkIfAny = async (folder: string) =>
  (await kindOf(folder)) === "folder" ? readLink(folder) : null;

async function pullInto(
  server: Server,
  info: SiteInfo,
  where: string | undefined,
  includeData = false,
): Promise<Output> {
  const folder = where ?? checkSlug(info.slug);
  const kind = await kindOf(folder);
  if (kind === "file") throw new UsageError(`${folder} is a file. Name a folder.`);

  const archive = await unpack(await server.download(info.id, includeData));
  for (const path of archive.files.keys()) checkName(path);
  const files: Files = new Map([...archive.files].filter(([path]) => !isHidden(path)));
  const hidden = [...archive.files.keys()].filter(isHidden);
  const { version } = exportOf(archive.info);
  const data = new Map(
    [...archive.data].map(([collection, bytes]) => [`${DATA}/${collection}.jsonl`, bytes]),
  );
  const note = linkFile({ server: server.origin, site: info.id, slug: info.slug, version }, files);
  let ours: string[] = [];
  let gone: string[] = [];

  if (kind === "folder") {
    const link = await readLink(folder);
    if (link?.server !== server.origin || link.site !== info.id)
      throw new UsageError(
        `${folder} already has other files in it. Pull into a new or empty folder.`,
      );
    const mine = await readFolder(folder);
    const edited = changedSince(link, mine.files).filter((path) => link.files.has(path));
    if (edited.length)
      throw new CliError(
        "conflict",
        `You changed these files in ${folder} since version ${link.version}, and pulling would lose that:\n${edited.map((path) => `  ${path}`).join("\n")}\nNothing was written. Push them first, or pull into another folder.`,
        { changed: edited },
      );
    gone = [...link.files.keys()].filter((path) => !files.has(path));
    ours = [...link.files.keys(), ...data.keys(), note[0]];
  }
  await replaceFiles(folder, new Map<string, Uint8Array | string>([...files, ...data, note]), {
    ours,
    gone,
  });
  return {
    text: lines(
      `Version ${version} of ${info.slug} is in ${folder} (${count(files.size, "file")}).`,
      includeData &&
        `Its data is in ${join(folder, DATA)}. That is a copy to read; push does not send it back.`,
      hidden.length > 0 &&
        `warning: hidden files were left out, and the next push will remove them from the site: ${hidden.join(", ")}`,
      `Edit the files, then: agent-sites push ${folder}`,
    ),
    json: {
      site: info.id,
      slug: info.slug,
      version,
      folder: resolve(folder),
      files: files.size,
      hidden,
    },
  };
}

/** Hidden, so it is never mistaken for part of the site. */
const DATA = ".agent-sites/data";

export async function push(
  folder: string,
  options: { message?: string | undefined; publish?: boolean | undefined },
): Promise<Output> {
  const link = await needLink(folder);
  const server = await connect(link.server);
  const { files, links } = await readFolder(folder);
  const findings = check(files, links);
  stopOnErrors(findings);

  const changed = changedSince(link, files);
  let { version } = link;
  if (changed.length) {
    try {
      const { url } = await server.tool<{ url: string }>("get_upload_link", {
        site: link.site,
        base_version: link.version,
        mode: "replace",
        message:
          options.message ??
          `Changed ${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ` and ${changed.length - 3} more` : ""}`,
      });
      ({ version } = await server.upload(url, await pack(plain(files))));
    } catch (error) {
      if (!(error instanceof CliError && error.code === "conflict")) throw error;
      // An earlier push may have arrived although its reply did not: then this is already saved.
      const newest = await unpack(await server.download(link.site, false));
      if (!sameFiles(newest.files, files)) throw explainConflict(folder, link, changed, error);
      ({ version } = exportOf(newest.info));
    }
    const note = linkFile({ ...link, version }, files);
    await replaceFiles(folder, new Map([note]), { ours: [note[0]] });
  }
  const published = options.publish
    ? await server.tool<Published>("publish_site", { site: link.site, version })
    : null;
  const { draft_url } = published
    ? { draft_url: "" }
    : await server.tool<SiteInfo>("get_site", { site: link.site });
  return {
    text: lines(
      showFindings(findings),
      changed.length
        ? `Saved version ${version} (${count(changed.length, "file")} changed).`
        : `Nothing changed since version ${version}.`,
      published
        ? describePublished(published)
        : `Draft: ${draft_url}\nMake it live with: agent-sites push ${folder} --publish`,
    ),
    json: { site: link.site, slug: link.slug, version, changed, published, findings },
  };
}

function explainConflict(
  folder: string,
  link: { slug: string; site: string; version: number },
  changed: string[],
  { details }: CliError,
) {
  const other = `${folder.replace(/\/+$/, "")}-latest`;
  const now = details.currentVersion ? `version ${details.currentVersion}` : "a newer version";
  return new CliError(
    "conflict",
    `Someone saved ${now} of ${link.slug} after you took version ${link.version}. Nothing was sent and nothing is lost.
To put your work on top of theirs:
  1. agent-sites pull ${link.slug} ${other}
  2. Redo your changes in ${other}. You changed: ${changed.join(", ")}
  3. agent-sites push ${other}`,
    { ...details, baseVersion: link.version, changed },
  );
}

const describePublished = (published: Published) =>
  lines(
    `Version ${published.version} is live: ${published.url}`,
    `${published.who_can_open} Change that at ${published.console_url}`,
    published.hosts_awaiting_approval.length > 0 &&
      `Approve these hosts there before the page can use them: ${published.hosts_awaiting_approval.join(", ")}`,
    published.secrets_missing.length > 0 &&
      `Enter these secrets there before the sources can run: ${published.secrets_missing.join(", ")}`,
  );

export async function create(
  folder: string,
  options: { server?: string | undefined; name?: string | undefined; starter?: string | undefined },
): Promise<Output> {
  const kind = await kindOf(folder);
  if (kind === "file")
    throw new UsageError(`${folder} is a file. To bring in one page: agent-sites import ${folder}`);
  if (kind === "folder" && (await readLink(folder)))
    throw new UsageError(
      `${folder} already belongs to a site. Save it with: agent-sites push ${folder}`,
    );
  const server = await connect(options.server);
  const name = options.name ?? basename(resolve(folder));
  if (kind !== "folder") {
    const info = await server.tool<SiteInfo>("create_site", {
      name,
      starter: options.starter ?? "blank",
    });
    const pulled = await pullInto(server, info, folder);
    return {
      text: `Made "${info.name}", private for now: ${info.draft_url}\n${pulled.text}`,
      json: { ...info, folder: resolve(folder) },
    };
  }
  if (options.starter) throw new UsageError("--starter is for a new or empty folder.");
  const { bundle, findings, title } = await readBundle(folder);
  if (bundle.info)
    throw new UsageError(`${folder} holds an export. Use: agent-sites import ${folder}`);
  const files = withManifest(bundle.files, options.name ?? title ?? name);
  const owned = { ours: [...bundle.files.keys()] };
  await checkRoom(folder, [MANIFEST_PATH], owned);
  const { site, text, json } = await sendNew(server, plain(files), findings, options.name);
  // The manifest may be new; the folder and the site must start out the same.
  const manifest = files.get(MANIFEST_PATH) as Uint8Array;
  const note = linkFile(
    { server: server.origin, site: site.id, slug: site.slug, version: site.draftVersion },
    files,
  );
  await replaceFiles(
    folder,
    new Map<string, Uint8Array | string>([[MANIFEST_PATH, manifest], note]),
    owned,
  );
  return { text: `${text}\nEdit the files, then: agent-sites push ${folder}`, json };
}

export async function exportSite(
  site: string,
  file: string | undefined,
  options: { server?: string | undefined },
): Promise<Output> {
  const server = await connect(options.server);
  const bytes = await server.download(site, true);
  const { slug, version } = exportOf(await readInfo(bytes));
  const target = file ?? `${slug}-v${version}.tar.gz`;
  try {
    await writeFile(target, bytes, { flag: "wx" });
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === "EEXIST"
      ? new UsageError(`${target} exists already. Name another file.`)
      : error;
  }
  // Saved first: whatever is wrong with the file, this may be the only copy someone gets.
  const { files, collections } = await countContents(bytes).catch((error) => {
    throw error instanceof CliError
      ? new CliError(
          "failed",
          `${target} was saved, but cannot be used: ${error.message} Delete it and try again.`,
          { file: resolve(target) },
        )
      : error;
  });
  return {
    text: lines(
      `Version ${version} of ${slug} is in ${target}: ${count(files, "file")}, ${count(sum(collections), "document")}.`,
      "People, secrets, older versions and activity are not in an export.",
    ),
    json: { file: resolve(target), slug, version, files, collections },
  };
}

export async function importSite(
  path: string,
  options: {
    server?: string | undefined;
    name?: string | undefined;
    data?: string | undefined;
    collection?: string | undefined;
  },
): Promise<Output> {
  if (Boolean(options.data) !== Boolean(options.collection))
    throw new UsageError(
      "--data and --collection go together: --data tasks.csv --collection tasks",
    );
  const { bundle, findings, title } = await readBundle(path);
  const plainName = basename(resolve(path)).replace(/\.(tar\.gz|tgz|html?)$/i, "");
  // An export without one is what a viewer downloads. A new one would hide that it is not whole.
  let files = bundle.info
    ? bundle.files
    : withManifest(bundle.files, options.name ?? title ?? plainName);
  const data = new Map(bundle.data);
  let added = false;
  if (options.data && options.collection) {
    if (data.get(options.collection)?.length)
      throw new UsageError(
        `${path} already has documents in "${options.collection}", and this would replace them. Give another name with --collection, or import without --data.`,
      );
    const text = await readText(options.data);
    data.set(options.collection, toDocuments(basename(options.data), text));
    ({ files, added } = withCollection(files, options.collection));
  }
  const server = await connect(options.server);
  const { text, json } = await sendNew(server, { ...bundle, files, data }, findings, options.name);
  return {
    text: lines(
      text,
      added &&
        `Only editors can read "${options.collection}" until you change its "access" in site.json.`,
      findings.length > 0 &&
        "Ask any connected agent to fix the warnings: it can edit the site by its address.",
    ),
    json,
  };
}

/** Shared by `create` from a folder and `import`. */
async function sendNew(
  server: Server,
  bundle: Archive,
  found: Finding[],
  name: string | undefined,
): Promise<Output & { site: Imported }> {
  const findings = [...found, ...findProblems(bundle.files)];
  stopOnErrors(findings);
  const site = await server.importArchive(await pack(bundle), name);
  const collections = countDocuments(bundle.data);
  return {
    site,
    text: lines(
      showFindings(findings),
      `Made "${site.name}" with ${count(bundle.files.size, "file")}${bundle.data.size ? ` and ${count(sum(collections), "document")}` : ""}, private for now.`,
      `Draft:   ${site.draftUrl}`,
      `Console: ${server.consoleUrl(site.id)}`,
    ),
    json: { ...site, files: bundle.files.size, collections, findings },
  };
}

/** Whatever someone has: an export, a page saved from another tool, or a folder of built files. */
async function readBundle(
  path: string,
): Promise<{ bundle: Archive; findings: Finding[]; title?: string | undefined }> {
  const kind = await kindOf(path);
  if (kind === "missing") throw new UsageError(`There is nothing at ${path}.`);
  if (kind === "empty") throw new UsageError(`${path} is empty.`);

  if (kind === "file") {
    if (/\.(tar\.gz|tgz)$/i.test(path)) {
      const bundle = await unpack(await readFile(path));
      return bundle.info ? { bundle, findings: [] } : describeFolder(path, bundle.files, []);
    }
    if (/\.html?$/i.test(path)) {
      const html = await readText(path);
      const title = pageTitle(html) ?? basename(path, extname(path));
      const page = new TextEncoder().encode(wholePage(html, title));
      return {
        bundle: plain(new Map([["index.html", page]])),
        findings: [],
        title,
      };
    }
    throw new UsageError(
      /\.zip$/i.test(path)
        ? `Unzip ${path} first, then import the folder.`
        : /\.[jt]sx$/i.test(path)
          ? `${path} is source code that a browser cannot run. Ask the tool that made it for a single HTML file, or build it and import the output folder.`
          : `${path} is not a .tar.gz, an .html page or a folder.`,
    );
  }
  const { files, links } = await readFolder(path);
  const exported = asExport(files);
  if (exported) return { bundle: exported, findings: linkFindings(links) };
  const settings = await readFile(join(path, HOSTING)).catch(() => null);
  if (settings) files.set(HOSTING, settings);
  return describeFolder(path, files, links);
}

const HOSTING = ".openai/hosting.json";

function describeFolder(path: string, all: Files, links: string[]) {
  const settings = all.get(HOSTING);
  const lost = settings && hostingBindings(settings);
  const files: Files = new Map([...all].filter(([name]) => !isHidden(name)));
  const page = files.get("index.html") && new TextDecoder().decode(files.get("index.html"));
  const built = ["dist/client", "dist", "build", "out", "public"].find((folder) =>
    files.has(`${folder}/index.html`),
  );
  const isSource = page
    ? /<script[^>]+src=["'][^"']+\.(tsx?|jsx)["']/i.test(page)
    : files.has("package.json") || built !== undefined;
  if (isSource)
    throw new UsageError(
      built
        ? `${path} holds source code and a built site. Import the built one: agent-sites import ${join(path, built)}`
        : `${path} holds source code that has to be built first (often "npm run build"). Then import the folder it makes, usually ${join(path, "dist")}.`,
    );
  const manifest = files.get(MANIFEST_PATH);
  const parsed = manifest && parseManifest(new TextDecoder().decode(manifest));
  return {
    bundle: plain(files),
    findings: [...(lost ? [lost] : []), ...linkFindings(links)],
    title: (parsed?.ok && parsed.manifest.name) || (page && pageTitle(page)) || undefined,
  };
}

const linkFindings = (links: string[]): Finding[] =>
  links.map((path) => ({
    level: "error",
    path,
    message:
      "This is a symbolic link, which could lead anywhere on this computer. Put the file itself here.",
  }));

const check = (files: Files, links: string[]) => [...linkFindings(links), ...findProblems(files)];

function stopOnErrors(findings: Finding[]) {
  const errors = findings.filter((finding) => finding.level === "error");
  if (errors.length)
    throw new CliError(
      "invalid",
      `Nothing was sent. Fix this first:\n${errors.map(describeFinding).join("\n")}`,
      { findings },
    );
}
const showFindings = (findings: Finding[]) =>
  findings.length > 0 && findings.map(describeFinding).join("\n");

export async function validate(folder: string): Promise<Output> {
  const kind = await kindOf(folder);
  if (kind !== "folder") throw new UsageError(`${folder} is not a folder with files in it.`);
  const { files, links } = await readFolder(folder);
  const findings = check(asExport(files)?.files ?? files, links);
  const errors = findings.filter((finding) => finding.level === "error").length;
  if (errors) throw new CliError("invalid", findings.map(describeFinding).join("\n"), { findings });
  return {
    text: lines(
      showFindings(findings),
      findings.length
        ? `It can be saved, with ${count(findings.length, "warning")}.`
        : "No problems found.",
    ),
    json: { findings },
  };
}

export async function move(
  site: string,
  options: { server?: string | undefined; to: string; name?: string | undefined },
): Promise<Output> {
  const from = await connect(options.server);
  const to = await connect(options.to);
  const before = await from.download(site, true);
  const source = await unpack(before);
  const made = await to.importArchive(before, options.name);
  const copy = await unpack(await to.download(made.id, true));

  const rows = compare(source, copy);
  const same = rows.every((row) => row.same);
  const report = lines(
    rows.map(
      (row) =>
        `  ${row.same ? "same     " : "DIFFERENT"}  ${row.what.padEnd(24)} ${row.source.count} -> ${row.copy.count}  ${row.source.hash.slice(0, 12)} ${row.same ? "=" : "!="} ${row.copy.hash.slice(0, 12)}`,
    ),
  );
  const json = {
    from: from.origin,
    to: to.origin,
    site: { id: made.id, slug: made.slug, url: made.url, draftUrl: made.draftUrl },
    same,
    compared: rows,
  };
  if (!same)
    throw new CliError(
      "mismatch",
      `The copy at ${to.consoleUrl(made.id)} is not the same as the original:\n${report}\nThe original is untouched. Trash the copy and try again.`,
      json,
    );
  return {
    text: lines(
      `Copied to ${to.origin} and read back. Files and data are the same:`,
      report,
      `Draft:   ${made.draftUrl}`,
      `Console: ${to.consoleUrl(made.id)}`,
      "The copy is private and not published. These do not travel: who it is shared with, secrets, approved hosts and older versions.",
      `The original at ${from.origin} is untouched. Trash it when you no longer need it.`,
    ),
    json,
  };
}

interface Digest {
  count: number;
  hash: string;
}

/** Files byte by byte; documents by id, content and times. Who wrote them may change on the way. */
export function compare(source: Archive, copy: Archive) {
  const digest = (items: string[]): Digest => ({
    count: items.length,
    hash: sha256(items.sort().join("\n")),
  });
  const files = ({ files }: Archive) =>
    digest([...files].map(([path, bytes]) => `${path} ${sha256(bytes)}`));
  const documents = ({ data }: Archive, collection: string) =>
    digest(
      jsonLines(data.get(collection)).map((line) => {
        const {
          id,
          data,
          createdAt,
          updatedAt,
          outside = true,
        } = JSON.parse(line) as ArchivedDocument;
        return canonical({ id, data, createdAt, updatedAt, outside });
      }),
    );
  const row = (what: string, a: Digest, b: Digest) => ({
    ...{ what, source: a, copy: b },
    same: a.hash === b.hash,
  });
  const collections = [...new Set([...source.data.keys(), ...copy.data.keys()])].sort();
  return [
    row("files", files(source), files(copy)),
    ...collections.map((name) =>
      row(`data ${name}`, documents(source, name), documents(copy, name)),
    ),
  ];
}

/** JSON with sorted keys: databases may give them back in another order. */
const canonical = (value: unknown) =>
  JSON.stringify(value, (_, part) =>
    typeof part === "object" && part !== null && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );

const jsonLines = (bytes: Uint8Array | undefined) =>
  new TextDecoder().decode(bytes).split("\n").filter(Boolean);

const countDocuments = (data: Map<string, Uint8Array>) =>
  Object.fromEntries([...data].map(([name, bytes]) => [name, jsonLines(bytes).length]));
const sum = (counts: Record<string, number>) =>
  Object.values(counts).reduce((total, number) => total + number, 0);

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new UsageError(`Could not read ${path}.`);
  }
}

export async function plugin(address: string, folder: string): Promise<Output> {
  const origin = serverOrigin(address);
  // Named after the server, so that plugins for two servers can be installed side by side.
  const marketplace = `agent-sites-${new URL(origin).host.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
  const kind = await kindOf(folder);
  if (kind === "file") throw new UsageError(`${folder} is a file. Name a folder.`);
  const about = await readFile(join(folder, "plugin", "plugin.json"), "utf8").catch(() => "");
  if (kind === "folder" && !about.includes('"name": "agent-sites"'))
    throw new UsageError(`${folder} already has other files in it. Name a new or empty folder.`);
  const files = await pluginFiles(origin, marketplace);
  await writePlugin(folder, files);
  const path = resolve(folder);
  return {
    text: `The plugin for ${origin} is in ${path}. Put that folder in a git repository to share it, or install it from here:
  Claude Code   claude plugin marketplace add ${path}
                claude plugin install agent-sites@${marketplace}
  Codex         codex plugin marketplace add ${path}
                codex plugin add agent-sites@${marketplace}
  Antigravity   agy plugin install ${join(path, "plugin")}`,
    json: { folder: path, marketplace, url: `${origin}/mcp`, files: [...files.keys()] },
  };
}
