/** Finding a site and deciding what an actor may do with it. */
import { atLeast } from "../actors.ts";
import type { Actor, Role, Site, SiteWithRole, Visibility } from "../contracts.ts";
import { first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Config, Sql, Statement } from "../ports.ts";

export interface SiteRow {
  id: string;
  slug: string;
  name: string;
  owner_id: string;
  visibility: Visibility;
  draft_version: number;
  live_version: number | null;
  created_at: string;
  updated_at: string;
  changed_by: string | null;
  changed_at: string | null;
}

/** Sites with who last changed them. Add the rest of the query, starting at WHERE or JOIN. */
export const selectSites = (rest: Statement, columns = ""): Statement => ({
  ...rest,
  sql: `SELECT sites.*, versions.attribution AS changed_by, versions.created_at AS changed_at${columns}
    FROM sites LEFT JOIN versions
      ON versions.site_id = sites.id AND versions.number = sites.draft_version ${rest.sql}`,
});

export const findRow = (control: Sql, idOrSlug: string) =>
  first<SiteRow>(
    control,
    selectSites(
      sql`WHERE (sites.id = ${idOrSlug} OR sites.slug = ${idOrSlug}) AND sites.trashed_at IS NULL`,
    ),
  );

export const fromRow = (row: SiteRow): Site => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  ownerId: row.owner_id,
  visibility: row.visibility,
  draftVersion: row.draft_version,
  liveVersion: row.live_version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function withRole(config: Config, row: SiteRow, role: Role): SiteWithRole {
  const { protocol } = new URL(config.appOrigin);
  return {
    ...fromRow(row),
    role,
    url: `${protocol}//${row.slug}.${config.sitesHost}`,
    draftUrl: `${protocol}//${row.slug}--draft.${config.sitesHost}`,
    lastChange:
      row.changed_by && row.changed_at
        ? { by: JSON.parse(row.changed_by), at: row.changed_at }
        : null,
  };
}

export const consoleUrl = (config: Config, siteId: string) => `${config.appOrigin}/sites/${siteId}`;

/** The person an actor is or acts for. */
export const personOf = (actor: Actor): string | null =>
  actor.kind === "user" || actor.kind === "agent" ? actor.userId : null;

export const mayTouch = (actor: Actor, siteId: string) =>
  actor.kind !== "agent" || actor.siteIds === null || actor.siteIds.includes(siteId);

export async function membership(
  control: Sql,
  siteId: string,
  userId: string,
): Promise<Role | null> {
  const row = await first<{ role: Role }>(
    control,
    sql`SELECT role FROM members WHERE site_id = ${siteId} AND user_id = ${userId}`,
  );
  return row?.role ?? null;
}

async function roleOn(control: Sql, site: SiteRow, actor: Actor): Promise<Role | null> {
  if (actor.kind === "system") return "owner";
  if (!mayTouch(actor, site.id)) return null;
  const userId = personOf(actor);
  const member = userId && (await membership(control, site.id, userId));
  if (member) return member;
  const belongs = "guest" in actor && !actor.guest;
  const open = site.visibility === "public" || (site.visibility === "organization" && belongs);
  return open ? "viewer" : null;
}

/** The site, if the actor has at least `minimum` on it. Does not check an agent's scopes. */
export async function open(
  { ports, config }: Context,
  actor: Actor,
  idOrSlug: string,
  minimum: Role = "viewer",
): Promise<SiteWithRole> {
  const row = await findRow(ports.control, idOrSlug);
  const role = row && (await roleOn(ports.control, row, actor));
  if (!row || !role || !atLeast(role, minimum))
    throw new SiteError(
      "not_found",
      `There is no site "${idOrSlug}" that you can open${minimum === "viewer" ? "" : ` as ${minimum}`}. Check the id in your list of sites, or ask the site's owner for access.`,
    );
  return withRole(config, row, role);
}
