import { attribute, requireScope, roleIn } from "../actors.ts";
import type {
  ActivityAction,
  ActivityDetails,
  ActivityEntry,
  Attribution,
  Report,
  SitesService,
  UncheckedSites,
} from "../contracts.ts";
import { all, chunks, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { findSite, open } from "./access.ts";

/** Whoever floods the reports of one site must not push the others off the admins' list. */
const REPORTS_PER_SITE = 5;
const REPORTS = 200;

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

interface ReportRow extends ActivityRow {
  site_id: string;
  name: string;
  slug: string;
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
      const rows = await all<ActivityRow>(
        control,
        sql`SELECT at, attribution, action, detail FROM activity
          WHERE site_id = ${site.id} AND action <> 'reported'
          ORDER BY at DESC, id DESC LIMIT 200`,
      );
      return rows.map((row) => fromRow(row) as ActivityEntry);
    },

    async reports(actor) {
      const mine = actor.identity.organizations.filter(({ role }) => role === "admin");
      if (!mine.length)
        throw new SiteError("forbidden", "Only an admin of an organization can read its reports.");
      const found = await control.batch(
        chunks(mine, 90).map((some) => ({
          sql: `SELECT recent.*, sites.name, sites.slug
            FROM (SELECT activity.*,
                ROW_NUMBER() OVER (PARTITION BY site_id ORDER BY at DESC, id DESC) AS place
              FROM activity WHERE action = 'reported') recent
            JOIN sites ON sites.id = recent.site_id
            WHERE recent.place <= ${REPORTS_PER_SITE}
              AND sites.organization IN (${some.map(() => "?").join(", ")})
            ORDER BY recent.at DESC, recent.id DESC LIMIT ${REPORTS}`,
          params: some.map(({ id }) => id),
        })),
      );
      const rows = found.flatMap((result) => result.rows as unknown as ReportRow[]);
      rows.sort((a, b) => (a.at > b.at ? -1 : 1));
      return rows.slice(0, REPORTS).map((row) => ({
        ...(fromRow(row) as Omit<Report, "site">),
        site: { id: row.site_id, name: row.name, slug: row.slug },
      }));
    },

    async record(siteId, actor, action, detail) {
      const site = await findSite(control, siteId);
      const role = site && roleIn(site, actor);
      const at = context.ports.now().toISOString();
      await control.batch([logged(siteId, at, attribute(actor, role), action, detail)]);
    },
  };
}
