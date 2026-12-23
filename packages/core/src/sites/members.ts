/** Who may open a site, and which outside hosts it may reach. People only. */
import { atLeast, attribute, requirePerson } from "../actors.ts";
import type { Role, SitesService } from "../contracts.ts";
import { all, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { consoleUrl, membership, open } from "./access.ts";
import { logged } from "./activity.ts";

const INVITE_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;

const setRole = (siteId: string, userId: string, role: Role, at: string): Statement =>
  sql`INSERT INTO members (site_id, user_id, role, added_at) VALUES (${siteId}, ${userId}, ${role}, ${at})
    ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role`;

const dropInvites = (siteId: string, email: string): Statement =>
  sql`DELETE FROM invites WHERE site_id = ${siteId} AND email = ${email} AND accepted_at IS NULL`;

export function createMembers(
  context: Context,
): Pick<
  SitesService,
  | "members"
  | "setMember"
  | "invite"
  | "invitation"
  | "acceptInvite"
  | "approvedHosts"
  | "setHostApproval"
> {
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
      return Promise.all(
        rows.map(async ({ user_id: userId, role }) => {
          const user = await services.auth.user(userId);
          return { userId, name: user?.name ?? "Deleted account", email: user?.email ?? "", role };
        }),
      );
    },

    async setMember(actor, siteId, userId, role) {
      requirePerson(actor, "change who a site is shared with", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "owner");
      if (userId === site.ownerId)
        throw new SiteError("forbidden", "The owner of a site cannot be removed or given less.");
      if (role === "owner")
        throw new SiteError("invalid", "A site has one owner. Choose editor or viewer.");
      const user = await services.auth.user(userId);
      const current = await membership(control, site.id, userId);
      if (role ? !user : !current)
        throw new SiteError("not_found", "That person is not here. Reload the list of members.");

      const at = now();
      const by = attribute(actor, site.role);
      await control.batch(
        role
          ? [
              setRole(site.id, userId, role, at),
              logged(site.id, at, by, "member.changed", { userId, role }),
            ]
          : [
              sql`DELETE FROM members WHERE site_id = ${site.id} AND user_id = ${userId}`,
              // An invite they have not used yet would let them straight back in.
              ...(user ? [dropInvites(site.id, user.email.toLowerCase())] : []),
              logged(site.id, at, by, "member.removed", { userId }),
            ],
      );
    },

    async invite(actor, siteId, input) {
      requirePerson(actor, "invite people", consoleUrl(config, siteId));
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
      const current = await membership(control, invite.site_id, actor.userId);
      const role = current && atLeast(current, invite.role) ? current : invite.role;
      const hash = await hashToken(token);
      const at = now();
      await guarded(
        control,
        [
          guard(sql`EXISTS (SELECT 1 FROM invites JOIN sites ON sites.id = invites.site_id
            WHERE invites.token_hash = ${hash} AND invites.accepted_at IS NULL AND sites.trashed_at IS NULL)`),
          sql`UPDATE invites SET accepted_at = ${at} WHERE token_hash = ${hash}`,
          setRole(invite.site_id, actor.userId, role, at),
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
          numbers.map((number) => services.sites.version(site.id, number as number)),
        );
        // Approved hosts end up in a response header, so only names the format accepted get in.
        if (!versions.some(({ manifest }) => manifest.hosts.includes(host)))
          throw new SiteError("invalid", `"${host}" is not in the "hosts" list of site.json.`);
      }
      const at = now();
      await control.batch([
        approved
          ? sql`INSERT INTO approved_hosts (site_id, host, approved_by, approved_at)
              VALUES (${site.id}, ${host}, ${actor.userId}, ${at}) ON CONFLICT (site_id, host) DO NOTHING`
          : sql`DELETE FROM approved_hosts WHERE site_id = ${site.id} AND host = ${host}`,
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
