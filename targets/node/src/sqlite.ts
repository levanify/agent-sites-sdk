import { DatabaseSync } from "node:sqlite";
import { LibraryFailed, type Sql, type SqlResult, sqliteFailure } from "@agent-sites/core";
import { Effect } from "effect";

/** One file, one process. For several servers on one database, use Postgres. */
export const openSqlite = (path: string) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => {
        const db = new DatabaseSync(path);
        db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
        return db;
      }),
      (db) => Effect.sync(() => db.close()),
    ),
    sqliteSql,
  );

function sqliteSql(db: DatabaseSync): Sql {
  const totalChanges = db.prepare("SELECT total_changes() AS n");
  const changesSoFar = () => (totalChanges.get() as { n: number }).n;
  return {
    dialect: "sqlite",
    // Synchronous from BEGIN to COMMIT, so batches of this process cannot interleave.
    batch: (statements) =>
      Effect.try({
        try: () => {
          db.exec("BEGIN IMMEDIATE");
          const results = statements.map(({ sql, params = [] }): SqlResult => {
            const before = changesSoFar();
            const rows = db.prepare(sql).all(...params) as SqlResult["rows"];
            return { rows, changes: changesSoFar() - before };
          });
          db.exec("COMMIT");
          return results;
        },
        catch: (cause) => {
          // A full disk makes SQLite roll back by itself; a second ROLLBACK would hide that error.
          if (db.isTransaction) db.exec("ROLLBACK");
          return new LibraryFailed({ cause });
        },
      }).pipe(Effect.catchTag("LibraryFailed", sqliteFailure)),
  };
}
