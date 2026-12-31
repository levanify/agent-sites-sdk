import { Context, Effect, Layer } from "effect";
import { attribute, requireScope, roleIn } from "../actors.ts";
import type { Actor, FileTree, SitesService } from "../contracts.ts";
import { purgeSiteData } from "../data/index.ts";
import { all, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import { logDefect } from "../log.ts";
import { Blobs, Control, SiteData } from "../ports.ts";
import { now, nowText } from "../time.ts";
import { SiteAccess } from "./access.ts";
import { logged } from "./activity.ts";
import { blobKey } from "./versions.ts";

const TRASH_DAYS = 30;
const DELETE_AT_ONCE = 1_000;
/** A version can list 2,000 files, and nothing limits how many versions a site has. */
const VERSIONS_AT_ONCE = 50;
const PURGES_PER_TICK = 10;

/** Sites trashed before this can no longer be restored, only purged. */
const cutoff = Effect.map(now, (date) =>
  new Date(date.getTime() - TRASH_DAYS * 24 * 60 * 60 * 1000).toISOString(),
);

const make = Effect.gen(function* () {
  const control = yield* Control;
  const blobs = yield* Blobs;
  const siteData = yield* SiteData;
  const access = yield* SiteAccess;

  /** Without a permission check: the caller has made one, or made the site a moment ago. */
  const moveToTrash = Effect.fnUntraced(function* (actor: Actor, siteId: string) {
    const at = yield* nowText;
    yield* run(control, [
      sql`UPDATE sites SET trashed_at = ${at}, updated_at = ${at} WHERE id = ${siteId}`,
      logged(siteId, at, attribute(actor, "owner"), "site.trashed", {}),
    ]);
  });

  /** Only what they own, because only an owner can put it there and take it back. */
  const trashOf = Effect.fnUntraced(function* (actor: Actor) {
    const sites = yield* access.sitesOf(actor, sql`sites.trashed_at > ${yield* cutoff}`);
    return sites.filter((site) => roleIn(site, actor) === "owner");
  });

  /** The hashes of every file that the site ever stored. */
  const filesOf = Effect.fnUntraced(function* (id: string) {
    const hashes = new Set<string>();
    for (let last = 0, page = VERSIONS_AT_ONCE; page === VERSIONS_AT_ONCE; ) {
      const versions: { number: number; files: string }[] = yield* all<{
        number: number;
        files: string;
      }>(
        control,
        sql`SELECT number, files FROM versions WHERE site_id = ${id} AND number > ${last}
          ORDER BY number LIMIT ${VERSIONS_AT_ONCE}`,
      );
      for (const { number, files } of versions) {
        for (const { hash } of Object.values(JSON.parse(files) as FileTree)) hashes.add(hash);
        last = number;
      }
      page = versions.length;
    }
    const unsaved = yield* all<{ hashes: string }>(
      control,
      sql`SELECT hashes FROM unsaved_files WHERE site_id = ${id}`,
    );
    for (const row of unsaved) for (const hash of row.hashes.split(" ")) hashes.add(hash);
    return hashes;
  });

  const purge = Effect.fn("Sites.purge")(function* (id: string) {
    const keys = [...(yield* filesOf(id))].map((hash) => blobKey(id, hash));
    for (let i = 0; i < keys.length; i += DELETE_AT_ONCE)
      yield* blobs.delete(keys.slice(i, i + DELETE_AT_ONCE));
    yield* purgeSiteData(siteData.of(id), id);
    yield* run(control, [
      sql`DELETE FROM shares WHERE site_id = ${id}`,
      sql`DELETE FROM site_sessions WHERE site_id = ${id}`,
      sql`DELETE FROM approved_hosts WHERE site_id = ${id}`,
      sql`DELETE FROM secrets WHERE site_id = ${id}`,
      sql`DELETE FROM sources WHERE site_id = ${id}`,
      sql`DELETE FROM transfers WHERE site_id = ${id}`,
      sql`DELETE FROM activity WHERE site_id = ${id}`,
      sql`DELETE FROM versions WHERE site_id = ${id}`,
      sql`DELETE FROM unsaved_files WHERE site_id = ${id}`,
      sql`DELETE FROM sites WHERE id = ${id}`,
    ]);
  });

  /**
   * Delete for good what was trashed over 30 days ago, and return how many sites that was. Runs on
   * every tick beside the refreshes, so it does a little at a time and never fails. The site's row
   * goes last: a purge that fails halfway is tried again on a later tick. In random order, so that
   * sites that cannot be purged do not hold up the others for ever.
   */
  const purgeTrash = Effect.gen(function* () {
    const sites = yield* all<{ id: string }>(
      control,
      sql`SELECT id FROM sites WHERE trashed_at <= ${yield* cutoff}
        ORDER BY random() LIMIT ${PURGES_PER_TICK}`,
    );
    const purged = yield* Effect.forEach(sites, ({ id }) =>
      purge(id).pipe(
        Effect.as(1),
        Effect.catchCause((cause) => Effect.as(logDefect(`Site ${id} was not purged`, cause), 0)),
      ),
    );
    return purged.reduce((sum, one) => sum + one, 0);
  }).pipe(
    Effect.catchCause((cause) => Effect.as(logDefect("The trash was not purged", cause), 0)),
    Effect.withSpan("Sites.purgeTrash"),
  );

  const service: Pick<SitesService, "trash" | "restore" | "listTrash"> = {
    trash: Effect.fn("Sites.trash")(function* (actor, siteId) {
      yield* Effect.fromResult(requireScope(actor, "publish"));
      const site = yield* access.open(actor, siteId, "owner");
      yield* moveToTrash(actor, site.id);
    }),

    restore: Effect.fn("Sites.restore")(function* (actor, siteId) {
      yield* Effect.fromResult(requireScope(actor, "publish"));
      if (!(yield* trashOf(actor)).some(({ id }) => id === siteId))
        return yield* refuse("not_found", `There is no site "${siteId}" in your trash to restore.`);
      const at = yield* nowText;
      yield* run(control, [
        sql`UPDATE sites SET trashed_at = NULL, updated_at = ${at} WHERE id = ${siteId}`,
        logged(siteId, at, attribute(actor, "owner"), "site.restored", {}),
      ]);
      return yield* access.open(actor, siteId);
    }),

    listTrash: Effect.fn("Sites.listTrash")(function* (actor) {
      yield* Effect.fromResult(requireScope(actor, "read"));
      const sites = yield* trashOf(actor);
      sites.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : 1));
      return yield* Effect.forEach(sites, (site) => access.withRole(site, "owner"), {
        concurrency: "unbounded",
      });
    }),
  };

  return { service, moveToTrash, purgeTrash };
});

/** What was deleted: how it gets there, how it comes back and when it is gone for good. */
export class Trash extends Context.Service<Trash, Effect.Success<typeof make>>()(
  "@agent-sites/core/Trash",
) {
  static readonly layer = Layer.effect(Trash, make);
}
