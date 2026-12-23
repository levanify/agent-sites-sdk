/** Commits, publishing and reading what was committed. */
import {
  describeAccess,
  LIMITS,
  MANIFEST_PATH,
  type Manifest,
  parseManifest,
  pathProblem,
  secretsUsed,
} from "@agent-sites/format";
import { attribute, requireScope } from "../actors.ts";
import type { Attribution, FileChange, FileEntry, SitesService, Version } from "../contracts.ts";
import { all, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashBytes } from "../ids.ts";
import type { Context } from "../platform.ts";
import { scheduleProblem } from "../sources/index.ts";
import { consoleUrl, open } from "./access.ts";
import { logged } from "./activity.ts";

const MESSAGE_LENGTH = 1_000;
const PARALLEL_UPLOADS = 6;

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

function applyEdits(path: string, bytes: Uint8Array, edits: Edits): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SiteError("invalid", `${path} is not text. Send its whole content instead of edits.`);
  }
  edits.forEach(({ oldText, newText }, index) => {
    const where = `${path}, edit ${index + 1}`;
    if (!oldText) throw new SiteError("invalid", `${where}: oldText must not be empty.`);
    const at = text.indexOf(oldText);
    let found = 0;
    for (let next = at; next !== -1; next = text.indexOf(oldText, next + 1)) found++;
    if (found !== 1)
      throw new SiteError(
        "invalid",
        found === 0
          ? `${where}: oldText was found 0 times and must occur exactly once. Read the file again and copy the text exactly, spaces and line breaks included. Earlier edits in the same change apply first.`
          : `${where}: oldText was found ${found} times and must occur exactly once. Add the lines around it until only one place matches.`,
      );
    text = text.slice(0, at) + newText + text.slice(at + oldText.length);
  });
  return text;
}

/** A site must also fit in a folder on any disk, including ones that ignore case. */
function checkTree(files: Map<string, FileEntry>): void {
  if (files.size > LIMITS.filesPerSite)
    throw new SiteError(
      "limit",
      `The site would have ${files.size} files; at most ${LIMITS.filesPerSite} are allowed.`,
    );
  let bytes = 0;
  const seen = new Map<string, string>();
  for (const [path, entry] of files) {
    bytes += entry.size;
    const key = path.normalize("NFC").toLowerCase();
    const other = seen.get(key);
    if (other !== undefined)
      throw new SiteError(
        "invalid",
        `"${other}" and "${path}" are the same file on many computers. Keep one of them.`,
      );
    seen.set(key, path);
  }
  for (const [key, path] of seen)
    for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
      const folder = seen.get(key.slice(0, slash));
      if (folder !== undefined)
        throw new SiteError(
          "invalid",
          `"${folder}" is a file, so it cannot also be the folder of "${path}". Rename one of them.`,
        );
    }
  if (bytes > LIMITS.siteBytes)
    throw new SiteError(
      "limit",
      `The site would be ${bytes} bytes; at most ${LIMITS.siteBytes} are allowed.`,
    );
}

const scheduleProblems = (manifest: Manifest): string[] =>
  Object.entries(manifest.sources).flatMap(([name, source]) => {
    const problem = scheduleProblem(source);
    return problem ? [`${MANIFEST_PATH} at sources.${name}: ${problem}`] : [];
  });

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
    for (const change of changes) {
      const { path } = change;
      const problem = pathProblem(path);
      if (problem) throw new SiteError("invalid", `The path "${path}" ${problem}.`);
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
          : applyEdits(path, await readFile(siteId, current as FileEntry), change.edits);
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      if (bytes.length > LIMITS.fileBytes)
        throw new SiteError(
          "limit",
          `"${path}" is ${bytes.length} bytes; a file can have at most ${LIMITS.fileBytes}.`,
        );
      const hash = await hashBytes(bytes);
      files.set(path, { hash, size: bytes.length });
      if (!stored.has(hash)) added.set(hash, bytes);
    }
    return { files, added };
  }

  async function readManifest(
    siteId: string,
    files: Map<string, FileEntry>,
    added: Map<string, Uint8Array>,
  ): Promise<Manifest> {
    const entry = files.get(MANIFEST_PATH);
    if (!entry)
      throw new SiteError(
        "invalid",
        `A site needs a ${MANIFEST_PATH} at its root. The smallest one is {"format": 1, "name": "My site"}.`,
      );
    const bytes = added.get(entry.hash) ?? (await readFile(siteId, entry));
    const result = parseManifest(new TextDecoder().decode(bytes));
    const problems = result.ok ? scheduleProblems(result.manifest) : result.problems;
    if (!result.ok || problems.length)
      throw new SiteError("invalid", problems.join("\n"), { problems });
    return result.manifest;
  }

  const conflict = (baseVersion: number, currentVersion: number) =>
    new SiteError(
      "conflict",
      `You started from version ${baseVersion}, but the newest is ${currentVersion}. Read version ${currentVersion}, make your change on top of it and commit again with that as the base.`,
      { currentVersion },
    );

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
      requireScope(actor, "write");
      const site = await open(context, actor, siteId, "editor");
      if (site.draftVersion !== baseVersion) throw conflict(baseVersion, site.draftVersion);
      if (!changes.length && !replaceAll)
        throw new SiteError("invalid", "There is nothing to commit. Send at least one change.");
      if (message.length > MESSAGE_LENGTH)
        throw new SiteError("limit", `Keep the message under ${MESSAGE_LENGTH} characters.`);

      const base = baseVersion ? (await version(site.id, baseVersion)).files : {};
      const { files, added } = await apply(
        site.id,
        new Map(Object.entries(base)),
        changes,
        replaceAll,
      );
      checkTree(files);
      const manifest = await readManifest(site.id, files, added);

      const uploads = [...added];
      for (let i = 0; i < uploads.length; i += PARALLEL_UPLOADS)
        await Promise.all(
          uploads
            .slice(i, i + PARALLEL_UPLOADS)
            .map(([hash, bytes]) => blobs.put(blobKey(site.id, hash), bytes)),
        );

      const number = baseVersion + 1;
      const at = ports.now().toISOString();
      const by = attribute(actor, site.role);
      await guarded(
        control,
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
        async () =>
          conflict(baseVersion, (await open(context, actor, site.id, "editor")).draftVersion),
      );
      return version(site.id, number);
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
