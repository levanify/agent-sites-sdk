import { attribute, requireScope } from "../actors.ts";
import type { Actor, FileTree, SitesService } from "../contracts.ts";
import { purgeSiteData } from "../data/index.ts";
import { all, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Ports } from "../ports.ts";
import { purgeSnapshots } from "../snapshots/index.ts";
import { accessOf, open, type SiteRow, sharedWith } from "./access.ts";
import { logged } from "./activity.ts";
import { blobKey } from "./versions.ts";

const TRASH_DAYS = 30;
const DELETE_AT_ONCE = 1_000;
/** A version can list 2,000 files, and nothing limits how many versions a site has. */
const VERSIONS_AT_ONCE = 50;
const PURGES_PER_TICK = 10;

/** Sites trashed before this can no longer be restored, only purged. */
const cutoff = (ports: Ports) =>
  new Date(ports.now().getTime() - TRASH_DAYS * 24 * 60 * 60 * 1000).toISOString();

/** Without a permission check: the caller has made one, or made the site a moment ago. */
export async function moveToTrash({ ports }: Context, actor: Actor, siteId: string) {
  const at = ports.now().toISOString();
  await ports.control.batch([
    sql`UPDATE sites SET trashed_at = ${at}, updated_at = ${at} WHERE id = ${siteId}`,
    logged(siteId, at, attribute(actor, "owner"), "site.trashed", {}),
  ]);
}

export function createTrash(
  context: Context,
): Pick<SitesService, "trash" | "restore" | "listTrash"> {
  const { ports } = context;

  return {
    async trash(actor, siteId) {
      requireScope(actor, "publish");
      const site = await open(context, actor, siteId, "owner");
      await moveToTrash(context, actor, site.id);
    },

    async restore(actor, siteId) {
      requireScope(actor, "publish");
      const gone = () =>
        new SiteError("not_found", `There is no site "${siteId}" in your trash to restore.`);
      const row = await first<SiteRow>(
        ports.control,
        sql`SELECT * FROM sites WHERE id = ${siteId} AND trashed_at IS NOT NULL`,
      );
      if (!row || (await accessOf(ports.control, row, actor))?.role !== "owner") throw gone();
      const at = ports.now().toISOString();
      await guarded(
        ports.control,
        [
          guard(sql`EXISTS (SELECT 1 FROM sites WHERE id = ${siteId}
            AND trashed_at > ${cutoff(ports)})`),
          sql`UPDATE sites SET trashed_at = NULL, updated_at = ${at} WHERE id = ${siteId}`,
          logged(siteId, at, attribute(actor, "owner"), "site.restored", {}),
        ],
        gone,
      );
      return open(context, actor, siteId);
    },

    async listTrash(actor) {
      requireScope(actor, "read");
      return sharedWith(
        context,
        actor,
        sql`members.role = 'owner' AND sites.trashed_at > ${cutoff(ports)}`,
      );
    },
  };
}

async function purge(ports: Ports, id: string): Promise<void> {
  const { control, blobs } = ports;
  const hashes = new Set<string>();
  for (let last = 0, page = VERSIONS_AT_ONCE; page === VERSIONS_AT_ONCE; ) {
    const versions = await all<{ number: number; files: string }>(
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
  const keys = [...hashes].map((hash) => blobKey(id, hash));
  for (let i = 0; i < keys.length; i += DELETE_AT_ONCE)
    await blobs.delete(keys.slice(i, i + DELETE_AT_ONCE));
  await purgeSnapshots(ports, id);
  await purgeSiteData(ports.siteData(id), id);
  await control.batch([
    sql`DELETE FROM members WHERE site_id = ${id}`,
    sql`DELETE FROM invites WHERE site_id = ${id}`,
    sql`DELETE FROM approved_hosts WHERE site_id = ${id}`,
    sql`DELETE FROM secrets WHERE site_id = ${id}`,
    sql`DELETE FROM sources WHERE site_id = ${id}`,
    sql`DELETE FROM webhooks WHERE site_id = ${id}`,
    sql`DELETE FROM domains WHERE site_id = ${id}`,
    sql`DELETE FROM webhook_changes WHERE site_id = ${id}`,
    sql`DELETE FROM transfers WHERE site_id = ${id}`,
    sql`DELETE FROM activity WHERE site_id = ${id}`,
    sql`DELETE FROM versions WHERE site_id = ${id}`,
    sql`DELETE FROM sites WHERE id = ${id}`,
  ]);
}

/**
 * Delete for good what was trashed over 30 days ago, and return how many sites that was. Runs on
 * every tick beside the refreshes, so it does a little at a time and never throws. The site's row
 * goes last: a purge that fails halfway is tried again on a later tick. In random order, so that sites
 * that cannot be purged do not hold up the others for ever.
 */
export async function purgeTrash({ ports }: Context): Promise<number> {
  let purged = 0;
  try {
    const sites = await all<{ id: string }>(
      ports.control,
      sql`SELECT id FROM sites WHERE trashed_at <= ${cutoff(ports)}
        ORDER BY random() LIMIT ${PURGES_PER_TICK}`,
    );
    for (const { id } of sites)
      try {
        await purge(ports, id);
        purged++;
      } catch (error) {
        console.error(`Site ${id} was not purged: ${(error as Error).name}`);
      }
  } catch (error) {
    console.error(`The trash was not purged: ${(error as Error).name}`);
  }
  return purged;
}
