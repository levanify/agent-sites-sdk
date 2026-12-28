/** Finding a site and deciding what an actor may do with it. */
import { asked } from "../access.ts";
import { administeredBy, atLeast, isOpenTo, principalsOf, strongest } from "../actors.ts";
import type {
  Actor,
  AgentActor,
  Attribution,
  Role,
  Site,
  SiteWithRole,
  UserActor,
  Visibility,
} from "../contracts.ts";
import { all, chunks, inList, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Config, Sql, Statement } from "../ports.ts";

export interface SiteRow {
  id: string;
  slug: string;
  name: string;
  owner_id: string;
  organization_id: string | null;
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

/** Rows are read only through this, so that a site its organization has closed is open nowhere. */
export async function readRows<Row extends SiteRow>(
  { ports, access }: Context,
  statement: Statement,
): Promise<Row[]> {
  const rows = await all<Row>(ports.control, statement);
  if (!access) return rows;
  return Promise.all(
    rows.map(async (row) => {
      const { organization_id: organization, visibility } = row;
      const open =
        visibility === "public" &&
        organization !== null &&
        (await asked(access.rules(organization))).sharePublicly;
      return { ...row, visibility: open ? "public" : "private" };
    }),
  );
}

/** Only domains contain dots, so the three kinds of key cannot be confused. */
export const findRow = async (context: Context, key: string): Promise<SiteRow | null> =>
  (
    await readRows(
      context,
      selectSites(
        sql`WHERE (sites.id = ${key} OR sites.slug = ${key} OR sites.id =
            (SELECT site_id FROM domains WHERE host = ${key} AND verified_at IS NOT NULL))
          AND sites.trashed_at IS NULL`,
      ),
    )
  )[0] ?? null;

export const fromRow = (row: SiteRow): Site => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  ownerId: row.owner_id,
  organizationId: row.organization_id,
  visibility: row.visibility,
  draftVersion: row.draft_version,
  liveVersion: row.live_version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function withRole(
  config: Config,
  row: SiteRow,
  { role, membership }: Pick<SiteWithRole, "role" | "membership">,
): SiteWithRole {
  const { protocol } = new URL(config.appOrigin);
  return {
    ...fromRow(row),
    role,
    membership,
    url: `${protocol}//${row.slug}.${config.sitesHost}`,
    draftUrl: `${protocol}//${row.slug}--draft.${config.sitesHost}`,
    lastChange:
      membership && row.changed_by && row.changed_at
        ? { by: JSON.parse(row.changed_by) as Attribution, at: row.changed_at }
        : null,
  };
}

export const consoleUrl = (config: Config, siteId: string) => `${config.appOrigin}/sites/${siteId}`;

export const mayTouch = (actor: Actor, siteId: string) =>
  actor.kind !== "agent" || actor.siteIds === null || actor.siteIds.includes(siteId);

/** Somebody in many groups has more principals than one statement may have parameters. */
const forPrincipals = async <Row>(actor: Actor, read: (some: string[]) => Promise<Row[]>) =>
  (await Promise.all(chunks(principalsOf(actor), 90).map(read))).flat();

/** The strongest role that the site was shared with them for. */
export async function membership(control: Sql, siteId: string, actor: Actor): Promise<Role | null> {
  const rows = await forPrincipals(actor, (some) =>
    all<{ role: Role }>(control, {
      sql: `SELECT role FROM members WHERE site_id = ? AND user_id ${inList(some)}`,
      params: [siteId, ...some],
    }),
  );
  return strongest(rows.map(({ role }) => role));
}

/** Every site that was shared with them, most recently changed first. `condition` is on `sites`. */
export async function sharedWith(
  context: Context,
  actor: Actor,
  condition: Statement,
): Promise<SiteWithRole[]> {
  const rows = await forPrincipals(actor, (some) =>
    readRows<SiteRow & { role: Role }>(
      context,
      selectSites(
        {
          sql: `JOIN members ON members.site_id = sites.id
            WHERE members.user_id ${inList(some)} AND ${condition.sql}`,
          params: [...some, ...(condition.params ?? [])],
        },
        ", members.role",
      ),
    ),
  );
  const sites = new Map<string, SiteWithRole>();
  for (const row of rows)
    if (mayTouch(actor, row.id) && !atLeast(sites.get(row.id)?.role ?? null, row.role))
      sites.set(row.id, withRole(context.config, row, asMember(row.role)));
  return [...sites.values()].sort(newestFirst);
}

export const newestFirst = (a: Site, b: Site) =>
  a.updatedAt === b.updatedAt ? (a.id < b.id ? -1 : 1) : a.updatedAt < b.updatedAt ? 1 : -1;

/** With Agent Access: they have the site from another organization, and do not learn who else has it. */
export const isFromOutside = ({ identity }: UserActor | AgentActor, { organizationId }: Site) =>
  identity !== undefined && !identity.organizations.some(({ id }) => id === organizationId);

/** For someone who was added to the site. */
export const asMember = (role: Role) => ({ role, membership: role });

export async function accessOf(
  control: Sql,
  site: SiteRow,
  actor: Actor,
): Promise<Pick<SiteWithRole, "role" | "membership"> | null> {
  if (actor.kind === "system") return { role: "owner", membership: null };
  if (!mayTouch(actor, site.id)) return null;
  const member = await membership(control, site.id, actor);
  // So that a site whose owners have left is not lost. What is on it stays closed to an admin until
  // they share it with themselves, which everyone on the site can see.
  if (site.organization_id && administeredBy(actor).includes(site.organization_id))
    return { role: "owner", membership: member };
  if (member) return asMember(member);
  const belongs = "guest" in actor && !actor.guest;
  return isOpenTo(site.visibility, belongs) ? { role: "viewer", membership: null } : null;
}

/** The site, if the actor has at least `minimum` on it. Does not check an agent's scopes. */
export async function open(
  context: Context,
  actor: Actor,
  idOrSlug: string,
  minimum: Role = "viewer",
): Promise<SiteWithRole> {
  const { ports, config } = context;
  const row = await findRow(context, idOrSlug);
  const access = row && (await accessOf(ports.control, row, actor));
  if (!row || !access || !atLeast(access.role, minimum))
    throw new SiteError(
      "not_found",
      `There is no site "${idOrSlug}" that you can open${minimum === "viewer" ? "" : ` as ${minimum}`}. Check the id in your list of sites, or ask the site's owner for access.`,
    );
  return withRole(config, row, access);
}

/** Number of the newest version they may read. Null when there is none yet. */
export const newestReadable = (site: SiteWithRole): number | null =>
  atLeast(site.role, "editor") ? site.draftVersion || null : site.liveVersion;
