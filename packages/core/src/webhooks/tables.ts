/** Statements that others put in their own batches. */
import type { Manifest } from "@agent-sites/format";
import { inList, sql } from "../db/sql.ts";
import type { Statement } from "../ports.ts";

/** Makes the site's rows match the version that goes live, in the batch that makes it live. */
export function publishWebhooks(siteId: string, { webhooks }: Manifest): Statement[] {
  const names = Object.keys(webhooks);
  const others = (column: string) => (names.length ? ` AND ${column} NOT ${inList(names)}` : "");
  return [
    {
      sql: `DELETE FROM webhooks WHERE site_id = ?${others("name")}`,
      params: [siteId, ...names],
    },
    {
      sql: `DELETE FROM webhook_changes WHERE site_id = ?${others("webhook")}`,
      params: [siteId, ...names],
    },
    ...Object.entries(webhooks).map(
      ([name, { collection, on }]) =>
        sql`INSERT INTO webhooks (site_id, name, collection, changes, state, message, failures)
          VALUES (${siteId}, ${name}, ${collection}, ${JSON.stringify(on)}, 'never_run', '', 0)
          ON CONFLICT (site_id, name) DO UPDATE SET
            collection = excluded.collection, changes = excluded.changes`,
    ),
  ];
}

/** Those that were stuck, perhaps on what an owner has just changed, get another try right away. */
export const retryWebhooks = (siteId: string, at: string): Statement =>
  sql`UPDATE webhooks SET next_run_at = ${at} WHERE site_id = ${siteId}
    AND next_run_at IS NOT NULL AND state IN ('waiting', 'failed')`;
