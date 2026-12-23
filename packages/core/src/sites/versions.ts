/** Commits, publishing and reading what was committed. */
import { describeAccess, MANIFEST_PATH, type Manifest, secretsUsed } from "@agent-sites/format";
import { attribute, requireScope } from "../actors.ts";
import type {
  Actor,
  Attribution,
  FileChange,
  FileEntry,
  SitesService,
  SiteWithRole,
  Version,
} from "../contracts.ts";
import { all, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashBytes } from "../ids.ts";
import type { Context } from "../platform.ts";
import { consoleUrl, open } from "./access.ts";
import { logged } from "./activity.ts";
import { checkFiles, checkMessage, readManifest } from "./check.ts";

export const PARALLEL_UPLOADS = 6;

export const blobKey = (siteId: string, hash: string) => `${siteId}/${hash}`;

interface VersionRow {
  number: number;
  message: string;
  attribution: string;
  created_at: string;
}

const summary = (row: VersionRow) => ({
  number: row.number,
  message: row.message,
  by: JSON.parse(row.attribution) as Attribution,
  createdAt: row.created_at,
});

type Edits = Extract<FileChange, { edits: unknown }>["edits"];

/** Characters that the edits of one commit may search through: seconds of work, not minutes. */
const SEARCHED_CHARACTERS = 200_000_000;
const OLD_TEXT_LENGTH = 1_000_000;

/**
 * Where `wanted` starts in `text`, up to the second place. Knuth-Morris-Pratt, which reads the text
 * once: `indexOf` can take minutes on repetitive text of a few hundred KB.
 */
function findTwo(text: string, wanted: string): number[] {
  if (wanted.length > text.length) return [];
  // For each start of `wanted`, how much of it could already be the start of another match.
  const overlap = new Int32Array(wanted.length);
  const extend = (matched: number, code: number) => {
    while (matched && wanted.charCodeAt(matched) !== code) matched = overlap[matched - 1] as number;
    return wanted.charCodeAt(matched) === code ? matched + 1 : 0;
  };
  for (let i = 1; i < wanted.length; i++)
    overlap[i] = extend(overlap[i - 1] as number, wanted.charCodeAt(i));

  const found: number[] = [];
  for (let i = 0, matched = 0; i < text.length && found.length < 2; i++) {
    matched = extend(matched, text.charCodeAt(i));
    if (matched === wanted.length) found.push(i + 1 - matched);
  }
  return found;
}

/** `budget` is shared by all files of a commit. */
function applyEdits(path: string, bytes: Uint8Array, edits: Edits, budget: { left: number }) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SiteError("invalid", `${path} is not text. Send its whole content instead of edits.`);
  }
  edits.forEach(({ oldText, newText }, index) => {
    const where = `${path}, edit ${index + 1}`;
    if (!oldText) throw new SiteError("invalid", `${where}: oldText must not be empty.`);
    budget.left -= text.length;
    if (budget.left < 0 || oldText.length > OLD_TEXT_LENGTH)
      throw new SiteError(
        "limit",
        `${where}: these edits are too much work for files this large. Send the whole content of the file instead, or fewer and shorter edits at a time.`,
      );
    const [at, second] = findTwo(text, oldText);
    if (at === undefined)
      throw new SiteError(
        "invalid",
        `${where}: oldText was found 0 times and must occur exactly once. Read the file again and copy the text exactly, spaces and line breaks included. Earlier edits in the same change apply first.`,
      );
    if (second !== undefined)
      throw new SiteError(
        "invalid",
        `${where}: oldText was found 2 times or more and must occur exactly once. Add the lines around it until only one place matches.`,
      );
    text = text.slice(0, at) + newText + text.slice(at + oldText.length);
  });
  return text;
}

const conflict = (baseVersion: number, currentVersion: number) =>
  new SiteError(
    "conflict",
    `You started from version ${baseVersion}, but the newest is ${currentVersion}. Read version ${currentVersion}, make your change on top of it and commit again with that as the base.`,
    { currentVersion },
  );

/** The site to commit to, if the actor may and nobody has committed since `baseVersion`. */
export async function openForCommit(
  context: Context,
  actor: Actor,
  siteId: string,
  baseVersion: number,
): Promise<SiteWithRole> {
  requireScope(actor, "write");
  const site = await open(context, actor, siteId, "editor");
  if (site.draftVersion !== baseVersion) throw conflict(baseVersion, site.draftVersion);
  return site;
}

/** The last step of a commit: the files are checked and their bytes are stored. */
export async function saveVersion(
  context: Context,
  actor: Actor,
  site: SiteWithRole,
  input: {
    baseVersion: number;
    files: Map<string, FileEntry>;
    manifest: Manifest;
    message: string;
  },
): Promise<Version> {
  const { baseVersion, files, manifest, message } = input;
  const number = baseVersion + 1;
  const at = context.ports.now().toISOString();
  const by = attribute(actor, site.role);
  await guarded(
    context.ports.control,
    [
      guard(sql`EXISTS (SELECT 1 FROM sites
        WHERE id = ${site.id} AND draft_version = ${baseVersion} AND trashed_at IS NULL)`),
      sql`INSERT INTO versions (site_id, number, message, attribution, files, manifest, file_count, created_at)
        VALUES (${site.id}, ${number}, ${message}, ${JSON.stringify(by)},
          ${JSON.stringify(Object.fromEntries(files))}, ${JSON.stringify(manifest)}, ${files.size}, ${at})`,
      sql`UPDATE sites SET draft_version = ${number}, updated_at = ${at} WHERE id = ${site.id}`,
      logged(site.id, at, by, "version.committed", { version: number, files: files.size }),
    ],
    // Reopening it reports a site trashed in the meantime as not found.
    async () => conflict(baseVersion, (await open(context, actor, site.id, "editor")).draftVersion),
  );
  return context.services.sites.version(site.id, number);
}

export function createVersions(
  context: Context,
): Pick<SitesService, "version" | "history" | "readFile" | "commit" | "publish"> {
  const { ports, config, services } = context;
  const { control, blobs } = ports;

  async function version(siteId: string, number: number): Promise<Version> {
    const row = await first<VersionRow & { files: string; manifest: string }>(
      control,
      sql`SELECT * FROM versions WHERE site_id = ${siteId} AND number = ${number}`,
    );
    if (!row)
      throw new SiteError("not_found", `This site has no version ${number}. Check its history.`);
    return {
      ...summary(row),
      // Without a prototype, so that looking up a path like "constructor" finds nothing.
      files: Object.assign(Object.create(null), JSON.parse(row.files)),
      manifest: JSON.parse(row.manifest),
    };
  }

  async function readFile(siteId: string, entry: FileEntry): Promise<Uint8Array> {
    const bytes = await blobs.get(blobKey(siteId, entry.hash));
    if (!bytes)
      throw new SiteError("upstream", "A stored file is missing from this server's file storage.");
    return bytes;
  }

  /** The file tree after `changes`, and the bytes that are not stored yet, by hash. */
  async function apply(
    siteId: string,
    base: Map<string, FileEntry>,
    changes: FileChange[],
    replaceAll: boolean,
  ) {
    const files = new Map(replaceAll ? [] : base);
    const stored = new Set([...base.values()].map((entry) => entry.hash));
    const added = new Map<string, Uint8Array>();
    const changed = new Set<string>();
    const budget = { left: SEARCHED_CHARACTERS };
    for (const change of changes) {
      const { path } = change;
      if (changed.has(path))
        throw new SiteError("invalid", `"${path}" is changed twice. Send one change per file.`);
      changed.add(path);

      const current = base.get(path);
      if (!("content" in change) && !current)
        throw new SiteError("invalid", `"${path}" is not in the version you started from.`);
      if ("delete" in change) {
        files.delete(path);
        continue;
      }
      const content =
        "content" in change
          ? change.content
          : applyEdits(path, await readFile(siteId, current as FileEntry), change.edits, budget);
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const hash = await hashBytes(bytes);
      files.set(path, { hash, size: bytes.length });
      if (!stored.has(hash)) added.set(hash, bytes);
    }
    return { files, added };
  }

  return {
    version,
    readFile,

    async history(actor, siteId) {
      requireScope(actor, "read");
      const site = await open(context, actor, siteId, "editor");
      const rows = await all<VersionRow & { file_count: number }>(
        control,
        sql`SELECT number, message, attribution, created_at, file_count FROM versions
          WHERE site_id = ${site.id} ORDER BY number DESC`,
      );
      return rows.map((row) => ({
        ...summary(row),
        fileCount: row.file_count,
        live: row.number === site.liveVersion,
      }));
    },

    async commit(actor, siteId, { baseVersion, changes, message, replaceAll = false }) {
      const site = await openForCommit(context, actor, siteId, baseVersion);
      if (!changes.length && !replaceAll)
        throw new SiteError("invalid", "There is nothing to commit. Send at least one change.");
      checkMessage(message);

      const base = baseVersion ? (await version(site.id, baseVersion)).files : {};
      const { files, added } = await apply(
        site.id,
        new Map(Object.entries(base)),
        changes,
        replaceAll,
      );
      checkFiles(files);
      const siteJson = files.get(MANIFEST_PATH) as FileEntry;
      const bytes = added.get(siteJson.hash) ?? (await readFile(site.id, siteJson));
      const manifest = readManifest(new TextDecoder().decode(bytes));

      const uploads = [...added];
      for (let i = 0; i < uploads.length; i += PARALLEL_UPLOADS)
        await Promise.all(
          uploads
            .slice(i, i + PARALLEL_UPLOADS)
            .map(([hash, bytes]) => blobs.put(blobKey(site.id, hash), bytes)),
        );

      return saveVersion(context, actor, site, { baseVersion, files, manifest, message });
    },

    async publish(actor, siteId, number) {
      requireScope(actor, "publish");
      const site = await open(context, actor, siteId, "editor");
      const { manifest } = await version(site.id, number);
      const at = ports.now().toISOString();
      await control.batch([
        sql`UPDATE sites SET live_version = ${number}, updated_at = ${at} WHERE id = ${site.id}`,
        logged(site.id, at, attribute(actor, site.role), "version.published", {
          version: number,
          previous: site.liveVersion,
        }),
      ]);
      await services.sources.sync(site.id, manifest);

      const approved = await services.sites.approvedHosts(site.id);
      // Not listSecrets, which only people may call.
      const secrets = await all<{ name: string }>(
        control,
        sql`SELECT name FROM secrets WHERE site_id = ${site.id}`,
      );
      const entered = new Set(secrets.map((secret) => secret.name));
      const needed = new Set(Object.values(manifest.sources).flatMap(secretsUsed));
      return {
        site: await open(context, actor, site.id),
        version: number,
        access: describeAccess(manifest),
        hostsAwaitingApproval: manifest.hosts.filter((host) => !approved.includes(host)),
        secretsMissing: [...needed].filter((name) => !entered.has(name)),
        consoleUrl: consoleUrl(config, site.id),
      };
    },
  };
}
