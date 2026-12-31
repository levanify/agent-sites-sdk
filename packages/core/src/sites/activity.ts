import { Effect } from "effect";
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
import { withinLimits } from "../data/limits.ts";
import { all, chunks, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import { newId } from "../ids.ts";
import { Control, SiteData, type Statement } from "../ports.ts";
import { isRecord, stored, storedBy } from "../stored.ts";
import { nowText } from "../time.ts";
import { SiteAccess } from "./access.ts";

/** Whoever floods the reports of one site must not push the others off the admins' list. */
const REPORTS_PER_SITE = 5;
const REPORTS = 200;
/** They have their own counts, so a flood of page writes cannot silence them. */
const REPORTS_A_MINUTE = { address: 5, site: 20 };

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
  by: storedBy(row.attribution),
  action: row.action,
  detail: stored(row.detail, isRecord),
});

type Activity = Pick<SitesService, "activity" | "reports"> &
  Pick<UncheckedSites, "record" | "report">;

export const makeActivity = Effect.gen(function* () {
  const control = yield* Control;
  const access = yield* SiteAccess;
  const data = yield* SiteData;

  const record: UncheckedSites["record"] = Effect.fn("Sites.record")(
    function* (siteId, actor, action, detail) {
      const site = yield* access.find(siteId);
      const role = site && roleIn(site, actor);
      yield* run(control, [logged(siteId, yield* nowText, attribute(actor, role), action, detail)]);
    },
  );

  const activity: Activity = {
    activity: Effect.fn("Sites.activity")(function* (actor, siteId) {
      yield* Effect.fromResult(requireScope(actor, "read"));
      const site = yield* access.open(actor, siteId, "editor");
      const rows = yield* all<ActivityRow>(
        control,
        sql`SELECT at, attribution, action, detail FROM activity
          WHERE site_id = ${site.id} AND action <> 'reported'
          ORDER BY at DESC, id DESC LIMIT 200`,
      );
      return rows.map((row) => fromRow(row) as ActivityEntry);
    }),

    reports: Effect.fn("Sites.reports")(function* (actor) {
      const mine = actor.identity.organizations.filter(({ role }) => role === "admin");
      if (!mine.length)
        return yield* refuse("forbidden", "Only an admin of an organization can read its reports.");
      const found = yield* run(
        control,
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
    }),

    report: Effect.fn("Sites.report")(function* (siteId, actor, said, address) {
      const db = data.of(siteId);
      const once = (bucket: string, max: number) =>
        withinLimits(db, siteId, [{ bucket, max, add: 1 }]);
      const allowed =
        (yield* once(`report-address:${address}`, REPORTS_A_MINUTE.address)) &&
        (yield* once("report-site", REPORTS_A_MINUTE.site));
      if (!allowed) return;
      yield* record(siteId, actor, "reported", said);
    }),

    record,
  };
  return activity;
});
