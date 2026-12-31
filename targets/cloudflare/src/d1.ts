import { attempt, type Sql, type SqlResult, sqliteFailure } from "@agent-sites/core";
import type { D1Database } from "@cloudflare/workers-types";
import { Effect } from "effect";

export const d1Sql = (db: D1Database): Sql => ({
  dialect: "sqlite",
  batch: (statements) =>
    attempt(() =>
      db.batch(statements.map(({ sql, params = [] }) => db.prepare(sql).bind(...params))),
    ).pipe(
      Effect.catchTag("LibraryFailed", sqliteFailure),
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
