import {
  administeredBy,
  attribute,
  requireMember,
  requirePerson,
  requireScope,
} from "../actors.ts";
import type { AgentActor, SitesService, UserActor } from "../contracts.ts";
import { guard, guarded, inList, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import {
  consoleUrl,
  findRow,
  fromRow,
  membership,
  newestFirst,
  open,
  readRows,
  selectSites,
  sharedWith,
  withRole,
} from "./access.ts";
import { createActivity, logged } from "./activity.ts";
import { createDomains } from "./domains.ts";
import { createMembers, refuseWithAccess } from "./members.ts";
import { createSharing } from "./sharing.ts";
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

/** The organization a new site belongs to, and the name under which its maker owns it. */
function homeOf(actor: UserActor | AgentActor, wanted: string | undefined) {
  const { userId, identity } = actor;
  if (!identity) return { organizationId: null, owner: userId };
  const { organizations } = identity;
  const chosen = wanted
    ? organizations.find(({ id }) => id === wanted)
    : organizations.length === 1
      ? organizations[0]
      : undefined;
  if (!chosen)
    throw new SiteError(
      "invalid",
      `Choose which organization the site is for: ${organizations.map(({ name }) => name).join(", ")}.`,
    );
  // It stops matching when they leave, and the site stays with the organization.
  return { organizationId: chosen.id, owner: `member:${chosen.id}:${userId}` };
}

export function createSites(context: Context): SitesService {
  const { ports, config } = context;
  const { control } = ports;

  async function insert(
    actor: UserActor | AgentActor,
    { organizationId, owner }: ReturnType<typeof homeOf>,
    name: string,
    slug: string,
  ) {
    const id = newId("site");
    const at = ports.now().toISOString();
    await guarded(
      control,
      [
        slugIsFree(slug),
        sql`INSERT INTO sites (id, slug, name, owner_id, organization_id, visibility, draft_version,
            created_at, updated_at)
          VALUES (${id}, ${slug}, ${name}, ${actor.userId}, ${organizationId}, 'private', 0, ${at}, ${at})`,
        sql`INSERT INTO members (site_id, user_id, role, added_at) VALUES (${id}, ${owner}, 'owner', ${at})`,
        logged(id, at, attribute(actor, "owner"), "site.created", { name, slug }),
      ],
      () => slugTaken(slug),
    );
    return id;
  }

  const { version, readFile, ...versions } = createVersions(context);
  const { approvedHosts, ...members } = createMembers(context);
  const { record, ...activity } = createActivity(context);

  return {
    ...versions,
    ...members,
    ...createSharing(context),
    ...createDomains(context),
    ...activity,
    ...createTrash(context),

    unchecked: {
      async find(key) {
        const row = await findRow(context, key);
        return row && fromRow(row);
      },
      membership: (siteId, person) => membership(control, siteId, person),
      version,
      readFile,
      approvedHosts,
      record,
    },

    async list(actor) {
      requireScope(actor, "read");
      return sharedWith(context, actor, sql`sites.trashed_at IS NULL`);
    },

    async listAdministered(actor) {
      const organizations = administeredBy(actor);
      if (!organizations.length) return [];
      const rows = await readRows(
        context,
        selectSites({
          sql: `WHERE sites.organization_id ${inList(organizations)} AND sites.trashed_at IS NULL`,
          params: organizations,
        }),
      );
      return rows
        .map((row) => withRole(config, row, { role: "owner", membership: null }))
        .sort(newestFirst);
    },

    async get(actor, idOrSlug, minimum) {
      requireScope(actor, "read");
      return open(context, actor, idOrSlug, minimum);
    },

    async create(actor, input) {
      requireScope(actor, "write");
      if (actor.kind !== "user" && actor.kind !== "agent")
        throw new SiteError("unauthorized", "Sign in to create a site.");
      requireMember(actor, "make sites");
      if (actor.kind === "agent" && actor.siteIds)
        throw new SiteError(
          "forbidden",
          `This connection is limited to certain sites, so it cannot make new ones. Ask the person to connect again without that limit at ${config.appOrigin}`,
        );
      const name = checkName(input.name);
      const home = homeOf(actor, input.organization);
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
      const at = ports.now().toISOString();
      await guarded(
        control,
        [
          ...(slug === site.slug ? [] : [slugIsFree(slug)]),
          sql`UPDATE sites SET name = ${name}, slug = ${slug}, updated_at = ${at} WHERE id = ${site.id}`,
          logged(site.id, at, attribute(actor, site.role), "site.renamed", { name, slug }),
        ],
        () => slugTaken(slug),
      );
      return open(context, actor, site.id);
    },

    async setVisibility(actor, siteId, visibility) {
      refuseWithAccess(context);
      requirePerson(actor, "change who can open a site", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "owner");
      const at = ports.now().toISOString();
      await control.batch([
        sql`UPDATE sites SET visibility = ${visibility}, updated_at = ${at} WHERE id = ${site.id}`,
        logged(site.id, at, attribute(actor, site.role), "visibility.changed", {
          from: site.visibility,
          to: visibility,
        }),
      ]);
      return open(context, actor, site.id);
    },
  };
}
