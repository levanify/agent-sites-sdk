/** Commits, publishing and reading what was committed. */
import {
  describeAccess,
  MANIFEST_PATH,
  type Manifest,
  readStoredManifest,
  secretsUsed,
} from "@agent-sites/format";
import { Context, Effect, Layer, Result } from "effect";
import { attribute, requireScope } from "../actors.ts";
import type {
  Actor,
  FileChange,
  FileEntry,
  SitesService,
  SiteWithRole,
  Version,
} from "../contracts.ts";
import { all, first, guard, guarded, run, sql } from "../db/sql.ts";
import { refuse, type SiteError } from "../errors.ts";
import { hashBytes, newId } from "../ids.ts";
import { Blobs, Control, consoleUrl, Settings } from "../ports.ts";
import { find } from "../search.ts";
import { publishSources } from "../sources/store.ts";
import { storedBy, storedFiles } from "../stored.ts";
import { later, now, nowText } from "../time.ts";
import { atLeast } from "../who.ts";
import { newestReadable, SiteAccess } from "./access.ts";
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
  by: storedBy(row.attribution),
  createdAt: row.created_at,
});

type Edits = Extract<FileChange, { edits: unknown }>["edits"];

/** Characters that the edits of one commit may search through: seconds of work, not minutes. */
const SEARCHED_CHARACTERS = 200_000_000;
const OLD_TEXT_LENGTH = 1_000_000;
/** How long an approval to publish a draft is good for. */
const REVIEW_MS = 10 * 60 * 1000;
/** Starts an address of something private in Agent Kit. */
const PRIVATE_REFERENCE = "kitref.v1.";

/** `budget` is shared by all files of a commit. */
function applyEdits(
  path: string,
  bytes: Uint8Array,
  edits: Edits,
  budget: { left: number },
): Result.Result<string, SiteError> {
  const problem = (...said: Parameters<typeof refuse>) => Result.fail(refuse(...said));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return problem("invalid", `${path} is not text. Send its whole content instead of edits.`);
  }
  for (const [index, { oldText, newText }] of edits.entries()) {
    const where = `${path}, edit ${index + 1}`;
    if (!oldText) return problem("invalid", `${where}: the text to replace must not be empty.`);
    budget.left -= text.length;
    if (budget.left < 0 || oldText.length > OLD_TEXT_LENGTH)
      return problem(
        "limit",
        `${where}: these edits are too much work for files this large. Send the whole content of the file instead, or fewer and shorter edits at a time.`,
      );
    const [at, second] = find(text, oldText, 2);
    if (at === undefined)
      return problem(
        "invalid",
        `${where}: the text to replace was found 0 times and must occur exactly once. Read the file again and copy the text exactly, spaces and line breaks included. Earlier edits in the same change apply first.`,
      );
    if (second !== undefined)
      return problem(
        "invalid",
        `${where}: the text to replace was found 2 times or more and must occur exactly once. Add the lines around it until only one place matches.`,
      );
    text = text.slice(0, at) + newText + text.slice(at + oldText.length);
  }
  return Result.succeed(text);
}

const conflict = (baseVersion: number, currentVersion: number) =>
  refuse(
    "conflict",
    `You started from version ${baseVersion}, but the newest is ${currentVersion}. Read version ${currentVersion}, make your change on top of it and commit again with that as the base.`,
    { currentVersion },
  );

const make = Effect.gen(function* () {
  const control = yield* Control;
  const blobs = yield* Blobs;
  const config = yield* Settings;
  const access = yield* SiteAccess;

  const version = Effect.fnUntraced(function* (siteId: string, number: number) {
    const row = yield* first<VersionRow & { files: string; manifest: string }>(
      control,
      sql`SELECT * FROM versions WHERE site_id = ${siteId} AND number = ${number}`,
    );
    if (!row)
      return yield* refuse("not_found", `This site has no version ${number}. Check its history.`);
    return {
      ...summary(row),
      // Without a prototype, so that looking up a path like "constructor" finds nothing.
      files: Object.assign(Object.create(null), storedFiles(row.files)),
      manifest: readStoredManifest(row.manifest),
    } as Version;
  });

  const readFile = Effect.fnUntraced(function* (siteId: string, entry: FileEntry) {
    const bytes = yield* blobs.get(blobKey(siteId, entry.hash));
    return (
      bytes ??
      (yield* refuse("upstream", "A stored file is missing from this server's file storage."))
    );
  });

  const approvedHosts = (siteId: string) =>
    Effect.map(
      all<{ host: string }>(
        control,
        sql`SELECT host FROM approved_hosts WHERE site_id = ${siteId} ORDER BY host`,
      ),
      (rows) => rows.map((row) => row.host),
    );

  /** The site to commit to, if the actor may and nobody has committed since `baseVersion`. */
  const openForCommit = Effect.fnUntraced(function* (
    actor: Actor,
    siteId: string,
    baseVersion: number,
  ) {
    yield* Effect.fromResult(requireScope(actor, "write"));
    const site = yield* access.open(actor, siteId, "editor");
    if (site.draftVersion !== baseVersion) return yield* conflict(baseVersion, site.draftVersion);
    return site;
  });

  /**
   * Before any of them is stored, so that a purge finds them if the rest fails. They cannot be
   * deleted then and there: a commit at the same time may have stored the same file.
   */
  const announceFiles = Effect.fnUntraced(function* (siteId: string, hashes: string[]) {
    if (!hashes.length) return null;
    const id = newId("files");
    yield* run(control, [
      sql`INSERT INTO unsaved_files (site_id, id, hashes)
        VALUES (${siteId}, ${id}, ${hashes.join(" ")})`,
    ]);
    return id;
  });

  const storeFile = (siteId: string, hash: string, bytes: Uint8Array) =>
    blobs.put(blobKey(siteId, hash), bytes);

  /** The last step of a commit: the files are checked and their bytes are stored. */
  const saveVersion = Effect.fnUntraced(function* (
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
  ) {
    const { baseVersion, files, announced, manifest, message } = input;
    const number = baseVersion + 1;
    const at = yield* nowText;
    const by = attribute(actor, site.role);
    yield* guarded(
      control,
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
      () =>
        Effect.flatMap(access.open(actor, site.id, "editor"), ({ draftVersion }) =>
          Effect.fail(conflict(baseVersion, draftVersion)),
        ),
    );
    return yield* version(site.id, number);
  });

  /** The file tree after `changes`, and the bytes that are not stored yet, by hash. */
  const apply = Effect.fnUntraced(function* (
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
        return yield* refuse("invalid", `"${path}" is changed twice. Send one change per file.`);
      changed.add(path);

      const current = base.get(path);
      if (!("content" in change) && !current)
        return yield* refuse("invalid", `"${path}" is not in the version you started from.`);
      if ("delete" in change) {
        files.delete(path);
        continue;
      }
      const content =
        "content" in change
          ? change.content
          : yield* Effect.fromResult(
              applyEdits(path, yield* readFile(siteId, current as FileEntry), change.edits, budget),
            );
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const hash = yield* hashBytes(bytes);
      files.set(path, { hash, size: bytes.length });
      if (!stored.has(hash)) added.set(hash, bytes);
    }
    return { files, added };
  });

  type Public = "readVersion" | "history" | "commit" | "approvePublication" | "publish";
  const service: Pick<SitesService, Public> = {
    readVersion: Effect.fn("Sites.readVersion")(function* (site, number) {
      const editor = atLeast(site.role, "editor");
      const newest = newestReadable(site);
      if (!newest)
        return yield* refuse(
          "not_found",
          editor
            ? "This site has no files yet. Add site.json and index.html, starting from version 0."
            : "This site has not been published yet, and only its editors can see a draft.",
        );
      if (editor) return yield* version(site.id, number ?? newest);
      if (number !== undefined && number !== newest)
        return yield* refuse("forbidden", `Only editors can read versions other than ${newest}.`);
      const { files, ...live } = yield* version(site.id, newest);
      delete files[MANIFEST_PATH];
      return { ...live, files };
    }),

    history: Effect.fn("Sites.history")(function* (actor, siteId) {
      yield* Effect.fromResult(requireScope(actor, "read"));
      const site = yield* access.open(actor, siteId, "editor");
      const rows = yield* all<VersionRow & { file_count: number }>(
        control,
        sql`SELECT number, message, attribution, created_at, file_count FROM versions
          WHERE site_id = ${site.id} ORDER BY number DESC`,
      );
      return rows.map((row) => ({
        ...summary(row),
        fileCount: row.file_count,
        live: row.number === site.liveVersion,
      }));
    }),

    commit: Effect.fn("Sites.commit")(function* (actor, siteId, input) {
      const { baseVersion, changes, message, replaceAll = false } = input;
      const site = yield* openForCommit(actor, siteId, baseVersion);
      if (!changes.length && !replaceAll)
        return yield* refuse("invalid", "There is nothing to commit. Send at least one change.");
      yield* Effect.fromResult(checkMessage(message));

      const base = baseVersion ? (yield* version(site.id, baseVersion)).files : {};
      const current = new Map(Object.entries(base));
      const { files, added } = yield* apply(site.id, current, changes, replaceAll);
      yield* Effect.fromResult(checkFiles(files));
      const siteJson = files.get(MANIFEST_PATH) as FileEntry;
      const bytes = added.get(siteJson.hash) ?? (yield* readFile(site.id, siteJson));
      const manifest = yield* Effect.fromResult(readManifest(new TextDecoder().decode(bytes)));

      const announced = yield* announceFiles(site.id, [...added.keys()]);
      yield* Effect.forEach(added, ([hash, bytes]) => storeFile(site.id, hash, bytes), {
        concurrency: PARALLEL_UPLOADS,
        discard: true,
      });
      return yield* saveVersion(actor, site, { baseVersion, files, announced, manifest, message });
    }),

    approvePublication: Effect.fn("Sites.approvePublication")(
      function* (actor, siteId, draft, live, address) {
        if (actor.kind !== "user")
          return yield* refuse(
            "forbidden",
            "Only the person reviewing this site may approve publication.",
          );
        const site = yield* access.open(actor, siteId, "editor");
        if (address !== site.url || site.draftVersion !== draft || site.liveVersion !== live)
          return yield* refuse(
            "conflict",
            "The destination or version changed. Review the draft again.",
          );
        const at = yield* now;
        const until = later(at, REVIEW_MS).toISOString();
        yield* guarded(
          control,
          [
            guard(
              sql`EXISTS (SELECT 1 FROM sites WHERE id=${site.id} AND slug=${site.slug} AND draft_version=${draft} AND COALESCE(live_version,0)=${live ?? 0} AND trashed_at IS NULL)`,
            ),
            sql`DELETE FROM publish_reviews WHERE site_id=${site.id} AND person=${actor.userId}`,
            sql`INSERT INTO publish_reviews VALUES(${site.id},${actor.userId},${draft},${live ?? 0},${address},${until})`,
            logged(site.id, at.toISOString(), attribute(actor, site.role), "version.approved", {
              version: draft,
            }),
          ],
          () => Effect.fail(refuse("conflict", "Review the newest draft.")),
        );
      },
    ),

    publish: Effect.fn("Sites.publish")(function* (actor, siteId, number, expected) {
      yield* Effect.fromResult(requireScope(actor, "publish"));
      const site = yield* access.open(actor, siteId, "editor");
      const managed = actor.kind === "agent" && actor.delegated;
      if (managed && (!expected || expected.draft !== number || expected.live === undefined))
        return yield* refuse(
          "invalid",
          "Send the exact reviewed version, expected_draft and expected_live. Use null before first publication.",
        );
      const { manifest, files } = yield* version(site.id, number);
      if (managed)
        for (const [path, entry] of Object.entries(files))
          if (
            path.includes(PRIVATE_REFERENCE) ||
            new TextDecoder().decode(yield* readFile(site.id, entry)).includes(PRIVATE_REFERENCE)
          )
            return yield* refuse(
              "invalid",
              "Remove private Agent Kit references before publishing.",
            );
      const date = yield* now;
      const at = date.toISOString();
      yield* guarded(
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
          ...publishSources(site.id, manifest, date),
        ],
        () =>
          // Reports a site trashed in the meantime as not found.
          Effect.andThen(
            access.open(actor, site.id, "editor"),
            Effect.fail(
              refuse(
                "conflict",
                managed
                  ? "Open the Sites console and approve this exact draft for Agent Kit. Review the live version again."
                  : "The draft or live version changed. Read the site again before publishing.",
              ),
            ),
          ),
      );

      const approved = yield* approvedHosts(site.id);
      // Not listSecrets, which only people may call.
      const secrets = yield* all<{ name: string }>(
        control,
        sql`SELECT name FROM secrets WHERE site_id = ${site.id}`,
      );
      const entered = new Set(secrets.map((secret) => secret.name));
      const needed = new Set(Object.values(manifest.sources).flatMap(secretsUsed));
      return {
        site: yield* access.open(actor, site.id),
        version: number,
        access: describeAccess(manifest),
        hostsAwaitingApproval: manifest.hosts.filter((host) => !approved.includes(host)),
        secretsMissing: [...needed].filter((name) => !entered.has(name)),
        consoleUrl: consoleUrl(config, site.id),
      };
    }),
  };

  return {
    ...{ service, version, readFile, approvedHosts },
    ...{ openForCommit, announceFiles, storeFile, saveVersion },
  };
});

/** Versions and their files, for the services that make, read and move them. Checks no permission. */
export class Versions extends Context.Service<Versions, Effect.Success<typeof make>>()(
  "@agent-sites/core/Versions",
) {
  static readonly layer = Layer.effect(Versions, make);
}
