import type { Principal } from "@agent-access/client";
import { attribute, requireScope, roleIn } from "../actors.ts";
import type { Actor, Role, SitesService } from "../contracts.ts";
import { guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import { findSite, open, sitesOf, withRole } from "./access.ts";
import { createActivity, logged } from "./activity.ts";
import { createShares } from "./shares.ts";
import { checkSlug, slugsFor } from "./slug.ts";
import { createTrash } from "./trash.ts";
import { createVersions } from "./versions.ts";

export { purgeTrash } from "./trash.ts";

const slugTaken = (slug: string) =>
  new SiteError("conflict", `The address "${slug}" is taken. Choose another one.`);

const slugIsFree = (slug: string) =>
  guard(sql`NOT EXISTS (SELECT 1 FROM sites WHERE slug = ${slug})`);

function checkName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 100)
    throw new SiteError("invalid", "A site needs a name of 1 to 100 characters.");
  return trimmed;
}

/** Whose a new site is: of the organization it is made in, or of its maker alone. */
function homeFor(actor: Actor, chosen: string | null | undefined) {
  if (actor.kind !== "user" && actor.kind !== "agent")
    throw new SiteError("unauthorized", "Sign in to make a site.");
  const { userId, identity } = actor;
  const ids = identity.organizations.map(({ id }) => id);
  if (actor.kind === "user" && chosen === undefined && ids.length > 1)
    throw new SiteError(
      "invalid",
      `Say which organization the site belongs to: ${identity.organizations.map(({ name }) => name).join(", ")}.`,
    );
  const organization =
    actor.kind === "agent" ? actor.organization : chosen === undefined ? (ids[0] ?? null) : chosen;
  if (organization !== null && !ids.includes(organization))
    throw new SiteError("not_found", "You are not in that organization. Choose one of yours.");
  const owner: Principal =
    organization === null ? `person:${userId}` : `member:${organization}:${userId}`;
  return { organization, owner };
}

type Home = ReturnType<typeof homeFor>;

export function createSites(context: Context): SitesService {
  const { ports } = context;
  const { control } = ports;

  async function insert(actor: Actor, home: Home, name: string, slug: string) {
    const id = newId("site");
    const at = ports.now().toISOString();
    await guarded(
      control,
      [
        slugIsFree(slug),
        sql`INSERT INTO sites (id, slug, name, organization, draft_version, created_at, updated_at)
          VALUES (${id}, ${slug}, ${name}, ${home.organization}, 0, ${at}, ${at})`,
        sql`INSERT INTO shares (site_id, principal, role, added_at)
          VALUES (${id}, ${home.owner}, 'owner', ${at})`,
        logged(id, at, attribute(actor, "owner"), "site.created", { name, slug }),
      ],
      () => slugTaken(slug),
    );
    return id;
  }

  const { version, readFile, ...versions } = createVersions(context);
  const { approvedHosts, ...shares } = createShares(context);
  const { record, ...activity } = createActivity(context);

  return {
    ...versions,
    ...shares,
    ...activity,
    ...createTrash(context),

    unchecked: {
      find: (idOrSlug) => findSite(control, idOrSlug),
      version,
      readFile,
      approvedHosts,
      record,
    },

    async list(actor) {
      requireScope(actor, "read");
      const sites = await sitesOf(control, actor, sql`sites.trashed_at IS NULL`);
      sites.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : 1));
      return Promise.all(sites.map((site) => withRole(context, site, roleIn(site, actor) as Role)));
    },

    async get(actor, idOrSlug, minimum) {
      requireScope(actor, "read");
      return open(context, actor, idOrSlug, minimum);
    },

    async create(actor, input) {
      requireScope(actor, "write");
      const home = homeFor(actor, input.organization);
      const name = checkName(input.name);
      if (input.slug !== undefined)
        return open(context, actor, await insert(actor, home, name, checkSlug(input.slug)));
      for (const slug of slugsFor(name))
        try {
          return await open(context, actor, await insert(actor, home, name, slug));
        } catch (error) {
          if (!(error instanceof SiteError && error.code === "conflict")) throw error;
        }
      throw new SiteError("conflict", "Could not find a free address. Pass a slug of your own.");
    },

    /** A new address breaks links and frees the old one for others, so it takes the owner. */
    async rename(actor, siteId, input) {
      const moving = input.slug !== undefined;
      requireScope(actor, moving ? "publish" : "write");
      const site = await open(context, actor, siteId, moving ? "owner" : "editor");
      const name = input.name === undefined ? site.name : checkName(input.name);
      const slug = input.slug === undefined ? site.slug : checkSlug(input.slug);
      // Only what is new is written: a colleague may be changing the other one right now.
      const changed = { ...(name !== site.name && { name }), ...(slug !== site.slug && { slug }) };
      if (!Object.keys(changed).length) return site;
      const at = ports.now().toISOString();
      await guarded(
        control,
        [
          ...(changed.slug === undefined ? [] : [slugIsFree(slug)]),
          sql`UPDATE sites SET name = COALESCE(${changed.name ?? null}, name),
            slug = COALESCE(${changed.slug ?? null}, slug), updated_at = ${at} WHERE id = ${site.id}`,
          logged(site.id, at, attribute(actor, site.role), "site.renamed", changed),
        ],
        () => slugTaken(slug),
      );
      return open(context, actor, site.id);
    },
  };
}
