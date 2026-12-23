import { attribute, requireScope } from "../actors.ts";
import type { ActivityEntry, Attribution, SitesService } from "../contracts.ts";
import { all, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { membership, open, personOf } from "./access.ts";

/** As a statement, so an action and its log entry commit together. */
export function logged(
  siteId: string,
  at: string,
  by: Attribution,
  action: string,
  detail: Record<string, unknown> = {},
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

const fromRow = (row: ActivityRow): ActivityEntry => ({
  at: row.at,
  by: JSON.parse(row.attribution),
  action: row.action,
  detail: JSON.parse(row.detail),
});

export function createActivity(
  context: Context,
): Pick<SitesService, "activity" | "reports" | "record"> {
  const { control } = context.ports;
  return {
    async activity(actor, siteId) {
      requireScope(actor, "read");
      const site = await open(context, actor, siteId, "editor");
      const rows = await all<ActivityRow>(
        control,
        sql`SELECT at, attribution, action, detail FROM activity WHERE site_id = ${site.id}
          ORDER BY at DESC, id DESC LIMIT 200`,
      );
      return rows.map(fromRow);
    },

    async reports(actor) {
      const user = await context.services.auth.user(actor.userId);
      if (!user?.isAdmin)
        throw new SiteError("forbidden", "Only an admin of this server can read reports.");
      const rows = await all<ActivityRow & { site_id: string; name: string; slug: string }>(
        control,
        sql`SELECT activity.at, activity.attribution, activity.action, activity.detail,
            activity.site_id, sites.name, sites.slug
          FROM activity JOIN sites ON sites.id = activity.site_id WHERE activity.action = 'reported'
          ORDER BY activity.at DESC, activity.id DESC LIMIT 200`,
      );
      return rows.map((row) => ({
        ...fromRow(row),
        site: { id: row.site_id, name: row.name, slug: row.slug },
      }));
    },

    async record(siteId, actor, action, detail) {
      const userId = personOf(actor);
      const role = userId ? await membership(control, siteId, userId) : null;
      const at = context.ports.now().toISOString();
      await control.batch([logged(siteId, at, attribute(actor, role), action, detail)]);
    },
  };
}
