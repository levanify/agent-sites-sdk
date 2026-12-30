/** Commits, publishing and reading what was committed. */
import {
  describeAccess,
  MANIFEST_PATH,
  type Manifest,
  readStoredManifest,
  secretsUsed,
} from "@agent-sites/format";
import { atLeast, attribute, requireScope } from "../actors.ts";
import type {
  Actor,
  Attribution,
  FileChange,
  FileEntry,
  SitesService,
  SiteWithRole,
  UncheckedSites,
  Version,
} from "../contracts.ts";
import { all, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashBytes, newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import { find } from "../search.ts";
import { publishSources } from "../sources/schedule.ts";
import { consoleUrl, newestReadable, open } from "./access.ts";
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
    if (!oldText)
      throw new SiteError("invalid", `${where}: the text to replace must not be empty.`);
    budget.left -= text.length;
    if (budget.left < 0 || oldText.length > OLD_TEXT_LENGTH)
      throw new SiteError(
        "limit",
        `${where}: these edits are too much work for files this large. Send the whole content of the file instead, or fewer and shorter edits at a time.`,
      );
    const [at, second] = find(text, oldText, 2);
    if (at === undefined)
      throw new SiteError(
        "invalid",
        `${where}: the text to replace was found 0 times and must occur exactly once. Read the file again and copy the text exactly, spaces and line breaks included. Earlier edits in the same change apply first.`,
      );
    if (second !== undefined)
      throw new SiteError(
        "invalid",
        `${where}: the text to replace was found 2 times or more and must occur exactly once. Add the lines around it until only one place matches.`,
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

/**
 * Before any of them is stored, so that a purge finds them if the rest fails. They cannot be deleted
 * then and there: a commit at the same time may have stored the same file.
 */
export async function announceFiles({ ports }: Context, siteId: string, hashes: string[]) {
  if (!hashes.length) return null;
  const id = newId("files");
  await ports.control.batch([
    sql`INSERT INTO unsaved_files (site_id, id, hashes)
      VALUES (${siteId}, ${id}, ${hashes.join(" ")})`,
  ]);
  return id;
}

/** The last step of a commit: the files are checked and their bytes are stored. */
export async function saveVersion(
  context: Context,
  actor: Actor,
  site: SiteWithRole,
  input: {
    baseVersion: number;
    files: Map<string, FileEntry>;
    /** From `announceFiles`. */
    announced: string | null;
    manifest: Manifest;
    message: string;
  },
): Promise<Version> {
  const { baseVersion, files, announced, manifest, message } = input;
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
      sql`DELETE FROM unsaved_files WHERE site_id = ${site.id} AND id = ${announced}`,
      logged(site.id, at, by, "version.committed", { version: number, files: files.size }),
    ],
    // Reopening it reports a site trashed in the meantime as not found.
    async () => conflict(baseVersion, (await open(context, actor, site.id, "editor")).draftVersion),
  );
  return context.services.sites.unchecked.version(site.id, number);
}

export function createVersions(
  context: Context,
): Pick<SitesService, "readVersion" | "history" | "commit" | "approvePublication" | "publish"> &
  Pick<UncheckedSites, "version" | "readFile"> {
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
      manifest: readStoredManifest(row.manifest),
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

    async readVersion(site, number) {
      const editor = atLeast(site.role, "editor");
      const newest = newestReadable(site);
      if (!newest)
        throw new SiteError(
          "not_found",
          editor
            ? "This site has no files yet. Add site.json and index.html, starting from version 0."
            : "This site has not been published yet, and only its editors can see a draft.",
        );
      if (editor) return version(site.id, number ?? newest);
      if (number !== undefined && number !== newest)
        throw new SiteError("forbidden", `Only editors can read versions other than ${newest}.`);
      const { files, ...live } = await version(site.id, newest);
      delete files[MANIFEST_PATH];
      return { ...live, files };
    },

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

      const announced = await announceFiles(context, site.id, [...added.keys()]);
      const uploads = [...added];
      for (let i = 0; i < uploads.length; i += PARALLEL_UPLOADS)
        await Promise.all(
          uploads
            .slice(i, i + PARALLEL_UPLOADS)
            .map(([hash, bytes]) => blobs.put(blobKey(site.id, hash), bytes)),
        );

      return saveVersion(context, actor, site, {
        ...{ baseVersion, files, announced, manifest, message },
      });
    },

    async approvePublication(actor, siteId, draft, live, address) {
      if (actor.kind !== "user")
        throw new SiteError(
          "forbidden",
          "Only the person reviewing this site may approve publication.",
        );
      const site = await open(context, actor, siteId, "editor");
      if (address !== site.url || site.draftVersion !== draft || site.liveVersion !== live)
        throw new SiteError(
          "conflict",
          "The destination or version changed. Review the draft again.",
        );
      const now = ports.now();
      await guarded(
        control,
        [
          guard(
            sql`EXISTS (SELECT 1 FROM sites WHERE id=${site.id} AND slug=${site.slug} AND draft_version=${draft} AND COALESCE(live_version,0)=${live ?? 0} AND trashed_at IS NULL)`,
          ),
          sql`DELETE FROM publish_reviews WHERE site_id=${site.id} AND person=${actor.userId}`,
          sql`INSERT INTO publish_reviews VALUES(${site.id},${actor.userId},${draft},${live ?? 0},${address},${new Date(now.getTime() + 600000).toISOString()})`,
          logged(site.id, now.toISOString(), attribute(actor, site.role), "version.approved", {
            version: draft,
          }),
        ],
        () => new SiteError("conflict", "Review the newest draft."),
      );
    },
    async publish(actor, siteId, number, expected) {
      requireScope(actor, "publish");
      const site = await open(context, actor, siteId, "editor");
      const managed = actor.kind === "agent" && actor.delegated;
      if (managed && (!expected || expected.draft !== number || expected.live === undefined))
        throw new SiteError(
          "invalid",
          "Send the exact reviewed version, expected_draft and expected_live. Use null before first publication.",
        );
      const { manifest, files } = await version(site.id, number);
      if (managed) {
        for (const [path, entry] of Object.entries(files)) {
          if (
            path.includes("kitref.v1.") ||
            new TextDecoder().decode(await readFile(site.id, entry)).includes("kitref.v1.")
          )
            throw new SiteError(
              "invalid",
              "Remove private Agent Kit references before publishing.",
            );
        }
      }
      const now = ports.now();
      const at = now.toISOString();
      await guarded(
        control,
        [
          guard(sql`EXISTS (SELECT 1 FROM sites WHERE id = ${site.id} AND trashed_at IS NULL)`),
          ...(expected
            ? [
                guard(sql`EXISTS (SELECT 1 FROM sites WHERE id = ${site.id}
                  AND draft_version = ${expected.draft} AND COALESCE(live_version, 0) = ${expected.live ?? 0})`),
              ]
            : []),
          ...(managed && expected
            ? [
                guard(sql`EXISTS (SELECT 1 FROM publish_reviews r JOIN sites s ON r.site_id=s.id
            WHERE s.id=${site.id} AND s.slug=${site.slug} AND r.person=${actor.userId} AND r.draft=${number}
            AND r.live=${expected.live ?? 0} AND r.destination=${site.url} AND r.until_at>${at})`),
              ]
            : []),
          sql`DELETE FROM publish_reviews WHERE site_id=${site.id}`,
          sql`UPDATE sites SET live_version = ${number}, updated_at = ${at} WHERE id = ${site.id}`,
          logged(site.id, at, attribute(actor, site.role), "version.published", {
            version: number,
            previous: site.liveVersion,
          }),
          ...publishSources(site.id, manifest, now),
        ],
        async () => {
          // Reports a site trashed in the meantime as not found.
          await open(context, actor, site.id, "editor");
          return new SiteError(
            "conflict",
            managed
              ? "Open the Sites console and approve this exact draft for Agent Kit. Review the live version again."
              : "The draft or live version changed. Read the site again before publishing.",
          );
        },
      );

      const approved = await services.sites.unchecked.approvedHosts(site.id);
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
