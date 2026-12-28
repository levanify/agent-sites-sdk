/** Who a site is shared with, for the share dialog of Agent Access. */
import type { Principal, Share, SharedItem } from "@agent-access/client";
import { asked } from "../access.ts";
import { attribute } from "../actors.ts";
import type { Role, SitesService, Visibility } from "../contracts.ts";
import { all, first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import { consoleUrl, open } from "./access.ts";
import { logged } from "./activity.ts";

const EVERYONE = "everyone";

export function createSharing(context: Context): Pick<SitesService, "sharing"> {
  const { ports, config, access } = context;
  const { control } = ports;

  return {
    async sharing(actor, siteId): Promise<SharedItem> {
      const site = await open(context, actor, siteId);
      const { id, organizationId } = site;
      if (!access || !organizationId)
        throw new SiteError("invalid", "This site belongs to no organization of Agent Access.");
      const by = attribute(actor, site.role);
      const at = () => ports.now().toISOString();

      /** As it was set. The site can be closed all the same, by a rule of its organization. */
      const visibility = async () => {
        const row = await first<{ visibility: Visibility }>(
          control,
          sql`SELECT visibility FROM sites WHERE id = ${id}`,
        );
        return row?.visibility ?? "private";
      };
      async function openTo(to: Visibility) {
        const from = await visibility();
        const now = at();
        await control.batch([
          sql`UPDATE sites SET visibility = ${to}, updated_at = ${now} WHERE id = ${id}`,
          logged(id, now, by, "visibility.changed", { from, to }),
        ]);
      }
      /** Checked in the batch: two owners may be taking the role from each other. */
      const anotherOwner = (principal: Principal) =>
        guard(sql`EXISTS (SELECT 1 FROM members
          WHERE site_id = ${id} AND role = 'owner' AND user_id <> ${principal})`);
      const lastOwner = () =>
        new SiteError("conflict", "Somebody has to own the site. Make another person owner first.");

      /** Kept with the entry: once they are gone from the list, nothing else says who it was. */
      const nameOf = async (principal: Principal) =>
        (await asked(access.call("describe", { principals: [principal] })))[0]?.name;

      return {
        name: site.name,
        url: consoleUrl(config, id),
        organization: organizationId,
        roles: site.role === "owner" ? ["viewer", "editor", "owner"] : [],

        async list() {
          const rows = await all<{ user_id: Principal; role: Role }>(
            control,
            sql`SELECT user_id, role FROM members WHERE site_id = ${id} ORDER BY added_at, user_id`,
          );
          const shares: Share[] = rows.map(({ user_id: principal, role }) => ({ principal, role }));
          if ((await visibility()) === "public")
            shares.push({ principal: EVERYONE, role: "viewer" });
          return shares;
        },
        async put({ principal, role }) {
          if (principal === EVERYONE) return openTo("public");
          if (role === "commenter") throw new SiteError("invalid", "Sites have no commenters.");
          const name = await nameOf(principal);
          const now = at();
          await guarded(
            control,
            [
              ...(role === "owner" ? [] : [anotherOwner(principal)]),
              sql`INSERT INTO members (site_id, user_id, role, added_at)
                VALUES (${id}, ${principal}, ${role}, ${now})
                ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role`,
              logged(id, now, by, "member.changed", { userId: principal, role, name }),
            ],
            lastOwner,
          );
        },
        async remove(principal) {
          if (principal === EVERYONE) return openTo("private");
          const name = await nameOf(principal);
          await guarded(
            control,
            [
              anotherOwner(principal),
              sql`DELETE FROM members WHERE site_id = ${id} AND user_id = ${principal}`,
              logged(id, at(), by, "member.removed", { userId: principal, name }),
            ],
            lastOwner,
          );
        },
      };
    },
  };
}
