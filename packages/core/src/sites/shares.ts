/** Who may open and change a site, and which outside hosts it may reach. People only. */
import type { Principal } from "@agent-access/client";
import { attribute, requirePerson } from "../actors.ts";
import type { Actor, Role, SitesService, UncheckedSites } from "../contracts.ts";
import { all, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { consoleUrl, open } from "./access.ts";
import { logged } from "./activity.ts";

export function createShares(
  context: Context,
): Pick<SitesService, "share" | "unshare" | "setHostApproval"> &
  Pick<UncheckedSites, "approvedHosts"> {
  const { ports, config, people, services } = context;
  const { control } = ports;

  async function approvedHosts(siteId: string): Promise<string[]> {
    const rows = await all<{ host: string }>(
      control,
      sql`SELECT host FROM approved_hosts WHERE site_id = ${siteId} ORDER BY host`,
    );
    return rows.map((row) => row.host);
  }

  async function change(
    actor: Actor,
    siteId: string,
    principal: Principal,
    role: Role | null,
    statement: (siteId: string, at: string) => Statement,
  ): Promise<void> {
    requirePerson(actor, "change who a site is shared with", consoleUrl(config, siteId));
    const site = await open(context, actor, siteId, "owner");
    const [listed] = await people.call("describe", { principals: [principal] });
    const at = ports.now().toISOString();
    await guarded(
      control,
      [
        statement(site.id, at),
        // After the change: of two owners who remove each other at the same moment, one stays.
        guard(sql`EXISTS (SELECT 1 FROM shares WHERE site_id = ${site.id} AND role = 'owner')`),
        logged(site.id, at, attribute(actor, site.role), "sharing.changed", {
          principal,
          name: listed?.name ?? "somebody",
          role,
        }),
      ],
      () => new SiteError("conflict", "Somebody has to own it. Make another person owner first."),
    );
  }

  return {
    approvedHosts,

    async share(actor, siteId, share) {
      const { principal, role } = share;
      if (role === "commenter")
        throw new SiteError("invalid", "Choose one of: viewer, editor, owner.");
      if (principal === "everyone") {
        if (role !== "viewer")
          throw new SiteError("invalid", "Everyone on the internet can only be viewer.");
        const { organization } = await services.sites.get(actor, siteId);
        if (!organization || !(await people.rules(organization)).sharePublicly)
          throw new SiteError(
            "forbidden",
            "Your organization does not allow opening things to the internet. Ask an admin.",
          );
      }
      await change(
        actor,
        siteId,
        principal,
        role,
        (id, at) => sql`INSERT INTO shares (site_id, principal, role, added_at)
          VALUES (${id}, ${principal}, ${role}, ${at})
          ON CONFLICT (site_id, principal) DO UPDATE SET role = excluded.role`,
      );
    },

    unshare: (actor, siteId, principal) =>
      change(
        actor,
        siteId,
        principal,
        null,
        (id) => sql`DELETE FROM shares WHERE site_id = ${id} AND principal = ${principal}`,
      ),

    async setHostApproval(actor, siteId, host, approved) {
      requirePerson(actor, "approve an outside host", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "owner");
      if (approved) {
        const numbers = [site.draftVersion, site.liveVersion].filter((number) => number);
        const versions = await Promise.all(
          numbers.map((number) => services.sites.unchecked.version(site.id, number as number)),
        );
        // Approved hosts end up in a response header, so only names the format accepted get in.
        if (!versions.some(({ manifest }) => manifest.hosts.includes(host)))
          throw new SiteError("invalid", `"${host}" is not in the "hosts" list of site.json.`);
      }
      const at = ports.now().toISOString();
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
