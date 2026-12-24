import { attribute, requireMember, requirePerson, requireScope } from "../actors.ts";
import type { Actor, SitesService, SiteWithRole } from "../contracts.ts";
import { all, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import {
  asMember,
  consoleUrl,
  findRow,
  fromRow,
  mayTouch,
  membership,
  open,
  personOf,
  type SiteRow,
  selectSites,
  withRole,
} from "./access.ts";
import { createActivity, logged } from "./activity.ts";
import { createMembers } from "./members.ts";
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

export function createSites(context: Context): SitesService {
  const { ports, config } = context;
  const { control } = ports;

  async function insert(actor: Actor, userId: string, name: string, slug: string) {
    const id = newId("site");
    const at = ports.now().toISOString();
    await guarded(
      control,
      [
        slugIsFree(slug),
        sql`INSERT INTO sites (id, slug, name, owner_id, visibility, draft_version, created_at, updated_at)
          VALUES (${id}, ${slug}, ${name}, ${userId}, 'private', 0, ${at}, ${at})`,
        sql`INSERT INTO members (site_id, user_id, role, added_at) VALUES (${id}, ${userId}, 'owner', ${at})`,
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
    ...activity,
    ...createTrash(context),

    unchecked: {
      async find(idOrSlug) {
        const row = await findRow(control, idOrSlug);
        return row && fromRow(row);
      },
      membership: (siteId, userId) => membership(control, siteId, userId),
      version,
      readFile,
      approvedHosts,
      record,
    },

    async list(actor) {
      requireScope(actor, "read");
      const userId = personOf(actor);
      if (!userId) return [];
      const rows = await all<SiteRow & { role: SiteWithRole["role"] }>(
        control,
        selectSites(
          sql`JOIN members ON members.site_id = sites.id
            WHERE members.user_id = ${userId} AND sites.trashed_at IS NULL
            ORDER BY sites.updated_at DESC, sites.id`,
          ", members.role",
        ),
      );
      return rows
        .filter((row) => mayTouch(actor, row.id))
        .map((row) => withRole(config, row, asMember(row.role)));
    },

    async get(actor, idOrSlug, minimum) {
      requireScope(actor, "read");
      return open(context, actor, idOrSlug, minimum);
    },

    async create(actor, input) {
      requireScope(actor, "write");
      const userId = personOf(actor);
      if (!userId) throw new SiteError("unauthorized", "Sign in to create a site.");
      requireMember(actor, "make sites");
      if (actor.kind === "agent" && actor.siteIds)
        throw new SiteError(
          "forbidden",
          `This connection is limited to certain sites, so it cannot make new ones. Ask the person to connect again without that limit at ${config.appOrigin}`,
        );
      const name = checkName(input.name);
      if (input.slug !== undefined)
        return open(context, actor, await insert(actor, userId, name, checkSlug(input.slug)));
      for (const slug of slugsFor(name))
        try {
          return await open(context, actor, await insert(actor, userId, name, slug));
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
