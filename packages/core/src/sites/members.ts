/** Who may open a site, and which outside hosts it may reach. People only. */

import type { Access, Principal } from "@agent-access/client";
import { hostsNeeded } from "@agent-sites/format";
import { asked } from "../access.ts";
import { atLeast, attribute, requireMember, requirePerson } from "../actors.ts";
import type {
  Attribution,
  Member,
  Role,
  SitesService,
  UncheckedSites,
  User,
} from "../contracts.ts";
import { all, chunks, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newId, newToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { retryWebhooks } from "../webhooks/tables.ts";
import { consoleUrl, isFromOutside, membership, open } from "./access.ts";
import { logged } from "./activity.ts";

const INVITE_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

/** For what the share dialog of Agent Access does instead. */
export function refuseWithAccess({ access }: Context): void {
  if (access)
    throw new SiteError(
      "invalid",
      "This server shares sites through Agent Access. Use the Share button on the site's page.",
    );
}

const dropInvites = (siteId: string, email: string): Statement =>
  sql`DELETE FROM invites WHERE site_id = ${siteId} AND email = ${email} AND accepted_at IS NULL`;

/**
 * For the auth service, which removes a person from the whole server in one batch. Their sites go to
 * the heir's trash, because what a removed person made must not go on as the heir's own, trusted
 * by the heir's agents. Restoring one is the heir's decision.
 */
export function leaveEverySite(
  { id, name, email }: User,
  heir: string,
  at: string,
  by: Attribution,
): Statement[] {
  const detail = JSON.stringify({ userId: id, name });
  return [
    sql`INSERT INTO activity (id, site_id, at, attribution, action, detail)
      SELECT CAST(${newId("act")} AS TEXT) || '_' || site_id, site_id, ${at}, ${JSON.stringify(by)},
        CASE role WHEN 'owner' THEN 'site.taken_over' ELSE 'member.removed' END, ${detail}
      FROM members WHERE user_id = ${id}`,
    sql`INSERT INTO members (site_id, user_id, role, added_at)
      SELECT site_id, ${heir}, 'owner', ${at} FROM members WHERE user_id = ${id} AND role = 'owner'
      ON CONFLICT (site_id, user_id) DO UPDATE SET role = 'owner'`,
    sql`DELETE FROM members WHERE user_id = ${id}`,
    sql`DELETE FROM invites WHERE accepted_at IS NULL AND (email = ${email} OR invited_by = ${id}
      OR site_id IN (SELECT id FROM sites WHERE owner_id = ${id}))`,
    sql`UPDATE sites SET owner_id = ${heir}, visibility = 'private', updated_at = ${at},
      trashed_at = COALESCE(trashed_at, ${at}) WHERE owner_id = ${id}`,
  ];
}

/** Agent Access knows the names behind the principals that a site is shared with. */
async function describe(
  access: Access,
  rows: { user_id: string; role: Role }[],
): Promise<Member[]> {
  const parts = await Promise.all(
    chunks(rows, 500).map(async (some) => {
      const principals = some.map((row) => row.user_id as Principal);
      const listed = await asked(access.call("describe", { principals }));
      return some.map(({ user_id: userId, role }, at) => ({
        ...{ userId, role },
        ...{ name: listed[at]?.name ?? "Somebody", email: listed[at]?.detail ?? "" },
      }));
    }),
  );
  return parts.flat();
}

export function createMembers(
  context: Context,
): Pick<
  SitesService,
  "members" | "setMember" | "invite" | "invitation" | "acceptInvite" | "setHostApproval"
> &
  Pick<UncheckedSites, "approvedHosts"> {
  const { ports, config, services } = context;
  const { control } = ports;
  const now = () => ports.now().toISOString();

  async function approvedHosts(siteId: string): Promise<string[]> {
    const rows = await all<{ host: string }>(
      control,
      sql`SELECT host FROM approved_hosts WHERE site_id = ${siteId} ORDER BY host`,
    );
    return rows.map((row) => row.host);
  }

  const findInvite = async (token: string) =>
    first<{ site_id: string; site_name: string; email: string; role: "editor" | "viewer" }>(
      control,
      sql`SELECT invites.site_id, invites.email, invites.role, sites.name AS site_name
        FROM invites JOIN sites ON sites.id = invites.site_id
        WHERE invites.token_hash = ${await hashToken(token)} AND invites.accepted_at IS NULL
          AND invites.expires_at > ${now()} AND sites.trashed_at IS NULL`,
    );

  return {
    approvedHosts,

    async members(actor, siteId) {
      requirePerson(actor, "see who a site is shared with", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "editor");
      const rows = await all<{ user_id: string; role: Role }>(
        control,
        sql`SELECT user_id, role FROM members WHERE site_id = ${site.id} ORDER BY added_at, user_id`,
      );
      if (context.access) return isFromOutside(actor, site) ? [] : describe(context.access, rows);
      return Promise.all(
        rows.map(async ({ user_id: userId, role }) => {
          const user = await services.auth.user(userId);
          return { userId, name: user?.name ?? "Deleted account", email: user?.email ?? "", role };
        }),
      );
    },

    async setMember(actor, siteId, userId, role) {
      refuseWithAccess(context);
      requirePerson(actor, "change who a site is shared with", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "owner");
      if (userId === site.ownerId)
        throw new SiteError("forbidden", "The owner of a site cannot be removed or given less.");
      if (role === "owner")
        throw new SiteError("invalid", "A site has one owner. Choose editor or viewer.");
      const user = await services.auth.user(userId);
      const at = now();
      const by = attribute(actor, site.role);
      await guarded(
        control,
        [
          guard(sql`EXISTS (SELECT 1 FROM members
            WHERE site_id = ${site.id} AND user_id = ${userId})`),
          ...(role
            ? [
                sql`UPDATE members SET role = ${role}
                  WHERE site_id = ${site.id} AND user_id = ${userId}`,
                logged(site.id, at, by, "member.changed", { userId, role }),
              ]
            : [
                sql`DELETE FROM members WHERE site_id = ${site.id} AND user_id = ${userId}`,
                // An invite they have not used yet would let them straight back in.
                ...(user ? [dropInvites(site.id, user.email.toLowerCase())] : []),
                logged(site.id, at, by, "member.removed", { userId }),
              ]),
        ],
        () =>
          new SiteError(
            "not_found",
            "That person is not on this site. Reload the list of people, or invite them.",
          ),
      );
    },

    async invite(actor, siteId, input) {
      refuseWithAccess(context);
      requirePerson(actor, "invite people", consoleUrl(config, siteId));
      requireMember(actor, "invite people");
      const site = await open(context, actor, siteId, "owner");
      const email = input.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254)
        throw new SiteError("invalid", "Enter one email address, such as ann@example.com.");
      const token = newToken("invite");
      const at = now();
      const expires = new Date(ports.now().getTime() + INVITE_DAYS * DAY).toISOString();
      await control.batch([
        dropInvites(site.id, email),
        sql`INSERT INTO invites (token_hash, site_id, email, role, invited_by, expires_at)
          VALUES (${await hashToken(token)}, ${site.id}, ${email}, ${input.role}, ${actor.userId}, ${expires})`,
        logged(site.id, at, attribute(actor, site.role), "member.invited", {
          email,
          role: input.role,
        }),
      ]);
      return { url: `${config.appOrigin}/invites/${token}` };
    },

    async invitation(token) {
      const invite = await findInvite(token);
      return invite && { siteName: invite.site_name, email: invite.email, role: invite.role };
    },

    async acceptInvite(actor, token) {
      refuseWithAccess(context);
      const unusable = () =>
        new SiteError(
          "not_found",
          "This invite was already used, has expired or was withdrawn. Ask the site's owner for a new one.",
        );
      const invite = await findInvite(token);
      if (!invite) throw unusable();
      if (invite.email !== actor.email.trim().toLowerCase())
        throw new SiteError(
          "forbidden",
          `This invite is for ${invite.email}, but you are signed in as ${actor.email}. Sign in with the invited address, or ask the site's owner to invite this one.`,
        );
      const current = await membership(control, invite.site_id, actor);
      const role = current && atLeast(current, invite.role) ? current : invite.role;
      const hash = await hashToken(token);
      const at = now();
      await guarded(
        control,
        [
          guard(sql`EXISTS (SELECT 1 FROM invites JOIN sites ON sites.id = invites.site_id
            WHERE invites.token_hash = ${hash} AND invites.accepted_at IS NULL AND sites.trashed_at IS NULL)`),
          sql`UPDATE invites SET accepted_at = ${at} WHERE token_hash = ${hash}`,
          sql`INSERT INTO members (site_id, user_id, role, added_at)
            VALUES (${invite.site_id}, ${actor.userId}, ${role}, ${at})
            ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role`,
          logged(invite.site_id, at, attribute(actor, role), "member.joined", { role }),
        ],
        unusable,
      );
      return open(context, actor, invite.site_id);
    },

    async setHostApproval(actor, siteId, host, approved) {
      requirePerson(actor, "approve an outside host", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "owner");
      if (approved) {
        const numbers = [site.draftVersion, site.liveVersion].filter((number) => number);
        const versions = await Promise.all(
          numbers.map((number) => services.sites.unchecked.version(site.id, number as number)),
        );
        // Approved hosts end up in a response header, so only names the format accepted get in.
        if (!versions.some(({ manifest }) => hostsNeeded(manifest).includes(host)))
          throw new SiteError("invalid", `site.json does not use the host "${host}".`);
      }
      const at = now();
      await control.batch([
        approved
          ? sql`INSERT INTO approved_hosts (site_id, host, approved_by, approved_at)
              VALUES (${site.id}, ${host}, ${actor.userId}, ${at}) ON CONFLICT (site_id, host) DO NOTHING`
          : sql`DELETE FROM approved_hosts WHERE site_id = ${site.id} AND host = ${host}`,
        retryWebhooks(site.id, at),
        logged(
          site.id,
          at,
          attribute(actor, site.role),
          approved ? "host.approved" : "host.withdrawn",
          { host },
        ),
      ]);
    },
  };
}
