import { GuardFailed, type Sql, type SqlResult } from "@agent-sites/core";
import type { D1Database } from "@cloudflare/workers-types";
import { Effect } from "effect";

export const d1Sql = (db: D1Database): Sql => ({
  dialect: "sqlite",
  batch: (statements) =>
    Effect.tryPromise({
      try: () =>
        db.batch(statements.map(({ sql, params = [] }) => db.prepare(sql).bind(...params))),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        isGuardFailure(error) ? Effect.fail(new GuardFailed()) : Effect.die(error),
      ),
      Effect.map((answers) =>
        answers.map(
          ({ results, meta }): SqlResult => ({
            rows: results as SqlResult["rows"],
            changes: meta.changes,
          }),
        ),
      ),
    ),
});

/** `ok = 1` is the CHECK on the `guards` table, and only there. */
export const isGuardFailure = (error: unknown) =>
  error instanceof Error && /CHECK constraint failed: ok = 1/.test(error.message);
