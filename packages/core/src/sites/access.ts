/** Finding a site and deciding what an actor may do with it. */
import type { Principal, Share } from "@agent-access/client";
import { Context, Effect, Layer } from "effect";
import { roleIn } from "../actors.ts";
import type {
  Actor,
  Attribution,
  Role,
  Site,
  SiteWithRole,
  UserActor,
  Visibility,
} from "../contracts.ts";
import { chunks, run, sql } from "../db/sql.ts";
import { refuse, type SiteError } from "../errors.ts";
import { Control, Settings, type SqlResult, type Statement } from "../ports.ts";
import { atLeast, People } from "../who.ts";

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

interface ShareRow extends Share {
  site_id: string;
}

export type FoundSite = Site & Pick<SiteWithRole, "lastChange">;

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

/** The sites and the shares of sites that a condition finds. */
const reads = ({ sql: condition, params }: Statement): Statement[] => [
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
];

function collect(results: SqlResult<unknown>[]): FoundSite[] {
  // A site that two of the conditions find is there once.
  const found = new Map<string, FoundSite>();
  for (const [sites, shares] of chunks(results, 2)) {
    const rows = (sites as SqlResult<SiteRow>).rows.filter((row) => !found.has(row.id));
    for (const row of rows) found.set(row.id, fromRow(row));
    const fresh = new Set(rows.map((row) => row.id));
    for (const { site_id, principal, role } of (shares as SqlResult<ShareRow>).rows)
      if (fresh.has(site_id)) found.get(site_id)?.shares.push({ principal, role });
  }
  return [...found.values()];
}

/** Leaves room for the other parameters of a condition. */
const PRINCIPALS_AT_ONCE = 90;

/** Number of the newest version they may read. Null when there is none yet. */
export const newestReadable = (site: SiteWithRole): number | null =>
  atLeast(site.role, "editor") ? site.draftVersion || null : site.liveVersion;

const make = Effect.gen(function* () {
  const control = yield* Control;
  const people = yield* People;
  const config = yield* Settings;

  /** Sites with their shares and who last changed them. `where` is about the table `sites`. */
  const findSites = (...where: Statement[]) =>
    Effect.map(run(control, where.flatMap(reads)), collect);

  /** Whether anybody at all can open it. Asks each time what its organization allows. */
  const isPublic = (site: Site) => Effect.map(people.roleOf(site, null), (role) => role !== null);

  const opening = Effect.fn("Sites.opening")(function* (
    site: Site,
    draft: boolean,
    user: UserActor | null,
  ) {
    const role = user && roleIn(site, user);
    if (draft) return { role, mayOpen: atLeast(role, "editor") };
    return { role, mayOpen: role !== null || (yield* isPublic(site)) };
  });

  const visibilityOf = Effect.fnUntraced(function* (
    site: Site,
  ): Effect.fn.Return<Visibility, SiteError> {
    if (yield* isPublic(site)) return "public";
    const whole = `organization:${site.organization}`;
    return site.shares.some(({ principal }) => principal === whole) ? "organization" : "private";
  });

  const withRole = Effect.fnUntraced(function* (site: FoundSite, role: Role) {
    const { protocol } = new URL(config.appOrigin);
    return {
      ...site,
      role,
      visibility: yield* visibilityOf(site),
      url: `${protocol}//${site.slug}.${config.sitesHost}`,
      draftUrl: `${protocol}//${site.slug}--draft.${config.sitesHost}`,
    } satisfies SiteWithRole;
  });

  const find = (idOrSlug: string) =>
    Effect.map(
      findSites(
        sql`(sites.id = ${idOrSlug} OR sites.slug = ${idOrSlug}) AND sites.trashed_at IS NULL`,
      ),
      ([site]) => site ?? null,
    );

  /** Sites that are shared with an actor in any role, together with `rest`. */
  const sitesOf = (actor: Actor, rest: Statement): Effect.Effect<FoundSite[]> => {
    const principals: Principal[] = "identity" in actor ? actor.identity.principals : [];
    if (!principals.length) return Effect.succeed([]);
    return findSites(
      ...chunks(principals, PRINCIPALS_AT_ONCE).map((some) => ({
        sql: `sites.id IN (SELECT site_id FROM shares WHERE principal IN (${some.map(() => "?").join(", ")}))
        AND ${rest.sql}`,
        params: [...some, ...(rest.params ?? [])],
      })),
    );
  };

  /** The site, if the actor has at least `minimum` on it. Does not check an agent's scopes. */
  const open = Effect.fnUntraced(function* (
    actor: Actor,
    idOrSlug: string,
    minimum: Role = "viewer",
  ) {
    const site = yield* find(idOrSlug);
    const role = site && roleIn(site, actor);
    if (!site || !role || !atLeast(role, minimum))
      return yield* refuse(
        "not_found",
        `There is no site "${idOrSlug}" that you can open${minimum === "viewer" ? "" : ` as ${minimum}`}. Check the id in your list of sites, or ask the site's owner for access.`,
      );
    return yield* withRole(site, role);
  });

  return { find, sitesOf, withRole, open, opening, isPublic };
});

export class SiteAccess extends Context.Service<SiteAccess, Effect.Success<typeof make>>()(
  "@agent-sites/core/SiteAccess",
) {
  static readonly layer = Layer.effect(SiteAccess, make);
}
