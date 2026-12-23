import { DatabaseSync } from "node:sqlite";
import { GuardFailed, type Sql, type SqlResult } from "@agent-sites/core";

/** One file, one process. For several servers on one database, use Postgres. */
export function openSqlite(path: string): Sql & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
  const totalChanges = db.prepare("SELECT total_changes() AS n");
  const changesSoFar = () => (totalChanges.get() as { n: number }).n;
  return {
    dialect: "sqlite",
    // Synchronous from BEGIN to COMMIT, so batches of this process cannot interleave.
    async batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map(({ sql, params = [] }): SqlResult => {
          const before = changesSoFar();
          const rows = db.prepare(sql).all(...params) as SqlResult["rows"];
          return { rows, changes: changesSoFar() - before };
        });
        db.exec("COMMIT");
        return results;
      } catch (error) {
        // A full disk makes SQLite roll back by itself; a second ROLLBACK would hide that error.
        if (db.isTransaction) db.exec("ROLLBACK");
        if (/CHECK constraint failed: ok = 1/.test((error as Error).message))
          throw new GuardFailed();
        throw error;
      }
    },
    close: () => db.close(),
  };
}
