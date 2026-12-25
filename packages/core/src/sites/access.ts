/** Finding a site and deciding what an actor may do with it. */
import type { People, Principal, Share } from "@agent-access/client";
import { atLeast, roleIn } from "../actors.ts";
import type { Actor, Attribution, Role, Site, SiteWithRole, Visibility } from "../contracts.ts";
import { chunks, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Config, Sql, SqlResult, Statement } from "../ports.ts";

interface SiteRow {
  id: string;
  slug: string;
  name: string;
  organization: string | null;
  draft_version: number;
  live_version: number | null;
  created_at: string;
  updated_at: string;
  changed_by: string | null;
  changed_at: string | null;
}

export type FoundSite = Site & Pick<SiteWithRole, "lastChange">;

/** Sites with their shares and who last changed them. `where` is about the table `sites`. */
export async function findSites(control: Sql, ...where: Statement[]): Promise<FoundSite[]> {
  const results = await control.batch(
    where.flatMap(({ sql: condition, params }) => [
      {
        sql: `SELECT sites.*, versions.attribution AS changed_by, versions.created_at AS changed_at
          FROM sites LEFT JOIN versions
            ON versions.site_id = sites.id AND versions.number = sites.draft_version
          WHERE ${condition}`,
        params,
      },
      {
        sql: `SELECT shares.* FROM shares JOIN sites ON sites.id = shares.site_id
          WHERE ${condition} ORDER BY shares.added_at, shares.principal`,
        params,
      },
    ]),
  );
  // A site that two of the conditions find is there once.
  const found = new Map<string, FoundSite>();
  for (const [sites, shares] of chunks(results as SqlResult<unknown>[], 2)) {
    const rows = (sites as SqlResult<SiteRow>).rows.filter((row) => !found.has(row.id));
    for (const row of rows) found.set(row.id, fromRow(row));
    const fresh = new Set(rows.map((row) => row.id));
    for (const { site_id, principal, role } of (shares as SqlResult<ShareRow>).rows)
      if (fresh.has(site_id)) found.get(site_id)?.shares.push({ principal, role });
  }
  return [...found.values()];
}

interface ShareRow extends Share {
  site_id: string;
}

const fromRow = (row: SiteRow): FoundSite => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  organization: row.organization,
  shares: [],
  draftVersion: row.draft_version,
  liveVersion: row.live_version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastChange:
    row.changed_by && row.changed_at
      ? { by: JSON.parse(row.changed_by) as Attribution, at: row.changed_at }
      : null,
});

export const findSite = async (control: Sql, idOrSlug: string): Promise<FoundSite | null> =>
  (
    await findSites(
      control,
      sql`(sites.id = ${idOrSlug} OR sites.slug = ${idOrSlug}) AND sites.trashed_at IS NULL`,
    )
  )[0] ?? null;

/** Leaves room for the other parameters of a condition. */
const PRINCIPALS_AT_ONCE = 90;

/** Sites that are shared with an actor in any role, together with `rest`. */
export async function sitesOf(control: Sql, actor: Actor, rest: Statement): Promise<FoundSite[]> {
  const principals: Principal[] = "identity" in actor ? actor.identity.principals : [];
  if (!principals.length) return [];
  return findSites(
    control,
    ...chunks(principals, PRINCIPALS_AT_ONCE).map((some) => ({
      sql: `sites.id IN (SELECT site_id FROM shares WHERE principal IN (${some.map(() => "?").join(", ")}))
        AND ${rest.sql}`,
      params: [...some, ...(rest.params ?? [])],
    })),
  );
}

/** Whether anybody at all can open it. Asks each time what its organization allows. */
export const isPublic = async (people: People, site: Site): Promise<boolean> =>
  (await people.roleOf(site, null)) !== null;

async function visibilityOf(people: People, site: Site): Promise<Visibility> {
  if (await isPublic(people, site)) return "public";
  const whole = `organization:${site.organization}`;
  return site.shares.some(({ principal }) => principal === whole) ? "organization" : "private";
}

export async function withRole(
  { config, people }: Context,
  site: FoundSite,
  role: Role,
): Promise<SiteWithRole> {
  const { protocol } = new URL(config.appOrigin);
  return {
    ...site,
    role,
    visibility: await visibilityOf(people, site),
    url: `${protocol}//${site.slug}.${config.sitesHost}`,
    draftUrl: `${protocol}//${site.slug}--draft.${config.sitesHost}`,
  };
}

export const consoleUrl = (config: Config, siteId: string) => `${config.appOrigin}/sites/${siteId}`;

/** The site, if the actor has at least `minimum` on it. Does not check an agent's scopes. */
export async function open(
  context: Context,
  actor: Actor,
  idOrSlug: string,
  minimum: Role = "viewer",
): Promise<SiteWithRole> {
  const site = await findSite(context.ports.control, idOrSlug);
  const role = site && roleIn(site, actor);
  if (!site || !role || !atLeast(role, minimum))
    throw new SiteError(
      "not_found",
      `There is no site "${idOrSlug}" that you can open${minimum === "viewer" ? "" : ` as ${minimum}`}. Check the id in your list of sites, or ask the site's owner for access.`,
    );
  return withRole(context, site, role);
}

/** Number of the newest version they may read. Null when there is none yet. */
export const newestReadable = (site: SiteWithRole): number | null =>
  atLeast(site.role, "editor") ? site.draftVersion || null : site.liveVersion;
