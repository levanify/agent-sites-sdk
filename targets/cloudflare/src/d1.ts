import { GuardFailed, type Sql, type SqlResult } from "@agent-sites/core";
import type { D1Database } from "@cloudflare/workers-types";

export function d1Sql(db: D1Database): Sql {
  return {
    dialect: "sqlite",
    async batch(statements) {
      try {
        const results = await db.batch(
          statements.map(({ sql, params = [] }) => db.prepare(sql).bind(...params)),
        );
        return results.map((result) => ({
          rows: result.results as SqlResult["rows"],
          changes: result.meta.changes,
        }));
      } catch (error) {
        throw isGuardFailure(error) ? new GuardFailed() : error;
      }
    },
  };
}

/** `ok = 1` is the CHECK on the `guards` table, and only there. */
export const isGuardFailure = (error: unknown) =>
  /CHECK constraint failed: ok = 1/.test((error as Error).message);
