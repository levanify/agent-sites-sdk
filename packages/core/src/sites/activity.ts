import { administeredBy, attribute, requireScope } from "../actors.ts";
import type {
  ActivityAction,
  ActivityDetails,
  ActivityEntry,
  Attribution,
  Report,
  SitesService,
  UncheckedSites,
} from "../contracts.ts";
import { all, inList, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { isFromOutside, membership, open } from "./access.ts";

/** Whoever floods the reports of one site must not push the others off the admin's list. */
const REPORTS_PER_SITE = 5;

/** As a statement, so an action and its log entry commit together. */
export function logged<Action extends ActivityAction>(
  siteId: string,
  at: string,
  by: Attribution,
  action: Action,
  detail: ActivityDetails[Action],
): Statement {
  return sql`INSERT INTO activity (id, site_id, at, attribution, action, detail)
    VALUES (${newId("act")}, ${siteId}, ${at}, ${JSON.stringify(by)}, ${action}, ${JSON.stringify(detail)})`;
}

interface ActivityRow {
  at: string;
  attribution: string;
  action: string;
  detail: string;
}

const fromRow = (row: ActivityRow) => ({
  at: row.at,
  by: JSON.parse(row.attribution) as Attribution,
  action: row.action,
  detail: JSON.parse(row.detail) as unknown,
});

export function createActivity(
  context: Context,
): Pick<SitesService, "activity" | "reports"> & Pick<UncheckedSites, "record"> {
  const { control } = context.ports;
  return {
    async activity(actor, siteId) {
      requireScope(actor, "read");
      const site = await open(context, actor, siteId, "editor");
      const outside =
        (actor.kind === "user" || actor.kind === "agent") && isFromOutside(actor, site);
      const rows = await all<ActivityRow>(
        control,
        sql`SELECT at, attribution, action, detail FROM activity
          WHERE site_id = ${site.id} AND action <> 'reported'
            AND action NOT LIKE ${outside ? "member.%" : ""}
          ORDER BY at DESC, id DESC LIMIT 200`,
      );
      return rows.map((row) => fromRow(row) as ActivityEntry);
    },

    async reports(actor) {
      const organizations = administeredBy(actor);
      const user = await context.services.auth.user(actor.userId);
      if (context.access ? !organizations.length : !user?.isAdmin)
        throw new SiteError("forbidden", "Only an admin can read reports.");
      const rows = await all<ActivityRow & { site_id: string; name: string; slug: string }>(
        control,
        {
          sql: `SELECT recent.*, sites.name, sites.slug
            FROM (SELECT id, site_id, at, attribution, action, detail,
                ROW_NUMBER() OVER (PARTITION BY site_id ORDER BY at DESC, id DESC) AS place
              FROM activity WHERE action = 'reported') recent
            JOIN sites ON sites.id = recent.site_id WHERE recent.place <= ${REPORTS_PER_SITE}
              ${context.access ? `AND sites.organization_id ${inList(organizations)}` : ""}
            ORDER BY recent.at DESC, recent.id DESC LIMIT 200`,
          params: organizations,
        },
      );
      return rows.map((row) => ({
        ...(fromRow(row) as Omit<Report, "site">),
        site: { id: row.site_id, name: row.name, slug: row.slug },
      }));
    },

    async record(siteId, actor, action, detail) {
      const role = await membership(control, siteId, actor);
      const at = context.ports.now().toISOString();
      await control.batch([logged(siteId, at, attribute(actor, role), action, detail)]);
    },
  };
}
