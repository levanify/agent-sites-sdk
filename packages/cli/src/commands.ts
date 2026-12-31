/** What each command does. They return what to show; cli.ts does the showing. */
import { readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { MANIFEST_PATH } from "@agent-sites/format";
import { Clock, Effect } from "effect";
import {
  type Archive,
  asExport,
  checkSlug,
  countContents,
  countDocuments,
  exportOf,
  type Files,
  pack,
  plain,
  readInfo,
  sum,
  unpack,
} from "./archive.ts";
import { linkFindings, readBundle, readText } from "./bundle.ts";
import { describeFinding, type Finding, findProblems } from "./checks.ts";
import { compare } from "./compare.ts";
import { findServer, saveKey, serverOrigin } from "./config.ts";
import { explainConflict, explainOlder } from "./conflicts.ts";
import { toDocuments, withCollection, withManifest } from "./convert.ts";
import { ifThere } from "./disk.ts";
import { type CliError, failed, failure, usage } from "./errors.ts";
import { checkRoom, kindOf, needLink, readFolder, readLink, replaceFiles } from "./folder.ts";
import { changedSince, checkName, isHidden, linkFile, sameFiles } from "./names.ts";
import { pluginFiles, writePlugin } from "./plugin.ts";
import { type Published, type Server, type SiteInfo, serverAt } from "./server.ts";

export interface Output {
  text: string;
  json: unknown;
}

const connect = (wanted?: string) => Effect.map(findServer(wanted), serverAt);

const lines = (...parts: (string | false | undefined | string[])[]) =>
  parts
    .flat()
    .filter((part) => part !== false && part !== undefined)
    .join("\n");

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? "" : "s"}`;

export const login = Effect.fn("login")(function* (
  address: string,
  askKey: (origin: string) => Effect.Effect<string, CliError>,
) {
  const origin = yield* Effect.fromResult(serverOrigin(address));
  const key = (yield* askKey(origin)).trim();
  if (!key) return yield* usage("No key was given.");
  const { sites } = yield* serverAt({ origin, key }).tool<{ sites: SiteInfo[] }>("list_sites");
  const path = yield* saveKey(origin, key);
  return {
    text: `Signed in to ${origin}. It can open ${count(sites.length, "site")}. The key is in ${path}, which only you can read.`,
    json: { server: origin, sites: sites.length },
  };
});

export const list = Effect.fn("list")(function* (options: { server?: string | undefined }) {
  const server = yield* connect(options.server);
  const { sites } = yield* server.tool<{ sites: SiteInfo[] }>("list_sites");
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
});

export const pull = Effect.fn("pull")(function* (
  site: string,
  folder: string | undefined,
  options: { server?: string | undefined; data?: boolean | undefined },
) {
  const known = folder ? yield* readLinkIfAny(folder) : null;
  const server = yield* connect(options.server ?? known?.server);
  return yield* pullInto(
    server,
    yield* server.tool<SiteInfo>("get_site", { site }),
    folder,
    options.data,
  );
});

const readLinkIfAny = Effect.fnUntraced(function* (folder: string) {
  return (yield* kindOf(folder)) === "folder" ? yield* readLink(folder) : null;
});

const pullInto = Effect.fn("pullInto")(function* (
  server: Server,
  info: SiteInfo,
  where: string | undefined,
  includeData = false,
) {
  const folder = where ?? (yield* Effect.fromResult(checkSlug(info.slug)));
  const kind = yield* kindOf(folder);
  if (kind === "file") return yield* usage(`${folder} is a file. Name a folder.`);

  const archive = yield* unpack(yield* server.download(info.id, includeData));
  for (const path of archive.files.keys()) yield* Effect.fromResult(checkName(path));
  const files: Files = new Map([...archive.files].filter(([path]) => !isHidden(path)));
  const hidden = [...archive.files.keys()].filter(isHidden);
  const { version } = yield* Effect.fromResult(exportOf(archive.info));
  const data = new Map(
    [...archive.data].map(([collection, bytes]) => [`${DATA}/${collection}.jsonl`, bytes]),
  );
  const note = linkFile({ server: server.origin, site: info.id, slug: info.slug, version }, files);
  let ours: string[] = [];
  let gone: string[] = [];

  if (kind === "folder") {
    const link = yield* readLink(folder);
    if (link?.server !== server.origin || link.site !== info.id)
      return yield* usage(
        `${folder} already has other files in it. Pull into a new or empty folder.`,
      );
    const mine = yield* readFolder(folder);
    const edited = changedSince(link, mine.files).filter((path) => link.files.has(path));
    if (edited.length)
      return yield* failure(
        "conflict",
        `You changed these files in ${folder} since version ${link.version}, and pulling would lose that:\n${edited.map((path) => `  ${path}`).join("\n")}\nNothing was written. Push them first, or pull into another folder.`,
        { changed: edited },
      );
    gone = [...link.files.keys()].filter((path) => !files.has(path));
    ours = [...link.files.keys(), ...data.keys(), note[0]];
  }
  yield* replaceFiles(folder, new Map<string, Uint8Array | string>([...files, ...data, note]), {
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
});

/** Hidden, so it is never mistaken for part of the site. */
const DATA = ".agent-sites/data";

export const push = Effect.fn("push")(function* (
  folder: string,
  options: { message?: string | undefined; publish?: boolean | undefined },
) {
  const link = yield* needLink(folder);
  const server = yield* connect(link.server);
  const { files, links } = yield* readFolder(folder);
  const findings = check(files, links);
  yield* stopOnErrors(findings);

  const changed = changedSince(link, files);
  let { version } = link;
  if (changed.length) {
    const message =
      options.message ??
      `Changed ${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ` and ${changed.length - 3} more` : ""}`;
    ({ version } = yield* server
      .tool<{ url: string }>("get_upload_link", {
        ...{ site: link.site, base_version: link.version, mode: "replace", message },
      })
      .pipe(
        Effect.flatMap(({ url }) =>
          Effect.flatMap(pack(plain(files)), (archive) => server.upload(url, archive)),
        ),
        Effect.catchIf(
          ({ code }) => code === "conflict",
          Effect.fnUntraced(function* (error) {
            // An earlier push may have arrived although its reply did not: then this is already saved.
            const newest = yield* unpack(yield* server.download(link.site, false));
            if (!sameFiles(newest.files, files))
              return yield* explainConflict(folder, link, changed, error);
            return yield* Effect.fromResult(exportOf(newest.info));
          }),
        ),
      ));
    const note = linkFile({ ...link, version }, files);
    yield* replaceFiles(folder, new Map([note]), { ours: [note[0]] });
  }
  const info = yield* server.tool<SiteInfo>("get_site", { site: link.site });
  if (options.publish && info.draft_version !== version)
    return yield* explainOlder(folder, { ...link, version }, info.draft_version);
  const published = options.publish
    ? yield* server.tool<Published>("publish_site", {
        site: link.site,
        version,
        // The server refuses if somebody saves or publishes from here on.
        expected_draft: version,
        expected_live: info.live_version,
      })
    : null;
  return {
    text: lines(
      showFindings(findings),
      changed.length
        ? `Saved version ${version} (${count(changed.length, "file")} changed).`
        : `Nothing changed since version ${version}.`,
      published
        ? describePublished(published)
        : `Draft: ${info.draft_url}\nMake it live with: agent-sites push ${folder} --publish`,
    ),
    json: { site: link.site, slug: link.slug, version, changed, published, findings },
  };
});

const describePublished = (published: Published) =>
  lines(
    `Version ${published.version} is live: ${published.url}`,
    `${published.who_can_open} Change that at ${published.console_url}`,
    published.hosts_awaiting_approval.length > 0 &&
      `Approve these hosts there before the page can use them: ${published.hosts_awaiting_approval.join(", ")}`,
    published.secrets_missing.length > 0 &&
      `Enter these secrets there before the sources can run: ${published.secrets_missing.join(", ")}`,
  );

export const create = Effect.fn("create")(function* (
  folder: string,
  options: { server?: string | undefined; name?: string | undefined; starter?: string | undefined },
) {
  const kind = yield* kindOf(folder);
  if (kind === "file")
    return yield* usage(`${folder} is a file. To bring in one page: agent-sites import ${folder}`);
  if (kind === "folder" && (yield* readLink(folder)))
    return yield* usage(
      `${folder} already belongs to a site. Save it with: agent-sites push ${folder}`,
    );
  const server = yield* connect(options.server);
  const name = options.name ?? basename(resolve(folder));
  if (kind !== "folder") {
    const info = yield* server.tool<SiteInfo>("create_site", {
      name,
      starter: options.starter ?? "blank",
    });
    const pulled = yield* pullInto(server, info, folder);
    return {
      text: `Made "${info.name}", private for now: ${info.draft_url}\n${pulled.text}`,
      json: { ...info, folder: resolve(folder) },
    };
  }
  if (options.starter) return yield* usage("--starter is for a new or empty folder.");
  const { bundle, findings, title } = yield* readBundle(folder);
  if (bundle.info)
    return yield* usage(`${folder} holds an export. Use: agent-sites import ${folder}`);
  const files = withManifest(bundle.files, options.name ?? title ?? name);
  const owned = { ours: [...bundle.files.keys()] };
  yield* checkRoom(folder, [MANIFEST_PATH], owned);
  const { site, text, json } = yield* sendNew(server, plain(files), findings, options.name);
  // The manifest may be new; the folder and the site must start out the same.
  const manifest = files.get(MANIFEST_PATH) as Uint8Array;
  const note = linkFile(
    { server: server.origin, site: site.id, slug: site.slug, version: site.draftVersion },
    files,
  );
  yield* replaceFiles(
    folder,
    new Map<string, Uint8Array | string>([[MANIFEST_PATH, manifest], note]),
    owned,
  );
  return { text: `${text}\nEdit the files, then: agent-sites push ${folder}`, json };
});

export const exportSite = Effect.fn("exportSite")(function* (
  site: string,
  file: string | undefined,
  options: { server?: string | undefined },
) {
  const server = yield* connect(options.server);
  const bytes = yield* server.download(site, true);
  const { slug, version } = yield* Effect.fromResult(exportOf(yield* readInfo(bytes)));
  const target = file ?? `${slug}-v${version}.tar.gz`;
  yield* Effect.tryPromise({
    try: () => writeFile(target, bytes, { flag: "wx" }),
    catch: (error) =>
      (error as NodeJS.ErrnoException).code === "EEXIST"
        ? usage(`${target} exists already. Name another file.`)
        : failed((error as Error).message),
  });
  // Saved first: whatever is wrong with the file, this may be the only copy someone gets.
  const { files, collections } = yield* countContents(bytes).pipe(
    Effect.mapError(({ message }) =>
      failure(
        "failed",
        `${target} was saved, but cannot be used: ${message} Delete it and try again.`,
        { file: resolve(target) },
      ),
    ),
  );
  return {
    text: lines(
      `Version ${version} of ${slug} is in ${target}: ${count(files, "file")}, ${count(sum(collections), "document")}.`,
      "People, secrets, older versions and activity are not in an export.",
    ),
    json: { file: resolve(target), slug, version, files, collections },
  };
});

export const importSite = Effect.fn("importSite")(function* (
  path: string,
  options: {
    server?: string | undefined;
    name?: string | undefined;
    data?: string | undefined;
    collection?: string | undefined;
  },
) {
  if (Boolean(options.data) !== Boolean(options.collection))
    return yield* usage("--data and --collection go together: --data tasks.csv --collection tasks");
  const { bundle, findings, title } = yield* readBundle(path);
  const plainName = basename(resolve(path)).replace(/\.(tar\.gz|tgz|html?)$/i, "");
  // An export without one is what a viewer downloads. A new one would hide that it is not whole.
  let files = bundle.info
    ? bundle.files
    : withManifest(bundle.files, options.name ?? title ?? plainName);
  const data = new Map(bundle.data);
  let added = false;
  if (options.data && options.collection) {
    if (data.get(options.collection)?.length)
      return yield* usage(
        `${path} already has documents in "${options.collection}", and this would replace them. Give another name with --collection, or import without --data.`,
      );
    const text = yield* readText(options.data);
    const now = new Date(yield* Clock.currentTimeMillis).toISOString();
    const documents = toDocuments(basename(options.data), text, now);
    data.set(options.collection, yield* Effect.fromResult(documents));
    ({ files, added } = withCollection(files, options.collection));
  }
  const server = yield* connect(options.server);
  const { text, json } = yield* sendNew(server, { ...bundle, files, data }, findings, options.name);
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
});

/** Shared by `create` from a folder and `import`. */
const sendNew = Effect.fn("sendNew")(function* (
  server: Server,
  bundle: Archive,
  found: Finding[],
  name: string | undefined,
) {
  const findings = [...found, ...findProblems(bundle.files)];
  yield* stopOnErrors(findings);
  const site = yield* server.importArchive(yield* pack(bundle), name);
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
});

const check = (files: Files, links: string[]) => [...linkFindings(links), ...findProblems(files)];

const stopOnErrors = Effect.fnUntraced(function* (findings: Finding[]) {
  const errors = findings.filter((finding) => finding.level === "error");
  if (errors.length)
    return yield* failure(
      "invalid",
      `Nothing was sent. Fix this first:\n${errors.map(describeFinding).join("\n")}`,
      { findings },
    );
});
const showFindings = (findings: Finding[]) =>
  findings.length > 0 && findings.map(describeFinding).join("\n");

export const validate = Effect.fn("validate")(function* (folder: string) {
  const kind = yield* kindOf(folder);
  if (kind !== "folder") return yield* usage(`${folder} is not a folder with files in it.`);
  const { files, links } = yield* readFolder(folder);
  const exported = yield* Effect.fromResult(asExport(files));
  const findings = check(exported?.files ?? files, links);
  const errors = findings.filter((finding) => finding.level === "error").length;
  if (errors)
    return yield* failure("invalid", findings.map(describeFinding).join("\n"), { findings });
  return {
    text: lines(
      showFindings(findings),
      findings.length
        ? `It can be saved, with ${count(findings.length, "warning")}.`
        : "No problems found.",
    ),
    json: { findings },
  };
});

export const move = Effect.fn("move")(function* (
  site: string,
  options: { server?: string | undefined; to: string; name?: string | undefined },
) {
  const from = yield* connect(options.server);
  const to = yield* connect(options.to);
  const before = yield* from.download(site, true);
  const source = yield* unpack(before);
  const made = yield* to.importArchive(before, options.name);
  const copy = yield* unpack(yield* to.download(made.id, true));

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
    return yield* failure(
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
});

export const plugin = Effect.fn("plugin")(function* (address: string, folder: string) {
  const origin = yield* Effect.fromResult(serverOrigin(address));
  // Named after the server, so that plugins for two servers can be installed side by side.
  const marketplace = `agent-sites-${new URL(origin).host.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`;
  const kind = yield* kindOf(folder);
  if (kind === "file") return yield* usage(`${folder} is a file. Name a folder.`);
  const about = yield* ifThere(() => readFile(join(folder, "plugin", "plugin.json"), "utf8"));
  if (kind === "folder" && !about?.includes('"name": "agent-sites"'))
    return yield* usage(`${folder} already has other files in it. Name a new or empty folder.`);
  const files = yield* pluginFiles(origin, marketplace);
  yield* writePlugin(folder, files);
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
});
