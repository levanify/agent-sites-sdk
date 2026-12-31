import { setTimeout as sleep } from "node:timers/promises";
import {
  GuardFailed,
  type Sql,
  type SqlResult,
  type SqlValue,
  type Statement,
} from "@agent-sites/core";
import pg from "pg";

const { builtins } = pg.types;

/** Results as SQLite gives them: every number a number, booleans 0 or 1. */
const parsers: Record<number, (text: string) => number> = {
  [builtins.INT8]: Number, // COUNT(*)
  [builtins.NUMERIC]: Number, // SUM of integers
  [builtins.BOOL]: (text) => (text === "t" ? 1 : 0),
};
const types = {
  getTypeParser: (oid: number, format?: "text" | "binary") =>
    parsers[oid] ?? pg.types.getTypeParser(oid, format),
} as pg.CustomTypesConfig;

/** `max` is how many connections may be open at once. */
export function openPostgres(connectionString: string, max = 5): Sql & { close(): Promise<void> } {
  const pool = new pg.Pool({ connectionString, types, max, connectionTimeoutMillis: 10_000 });
  // A connection that drops, busy or idle, is replaced on the next query; unhandled, its error event
  // would end the process. A busy one also fails its query, which is where that is dealt with.
  pool.on("error", (error) => console.error(`Postgres connection lost: ${error.message}`));
  pool.on("connect", (client) => client.on("error", () => {}));
  return {
    dialect: "postgres",
    async batch(statements) {
      const queries = statements.map(toPostgres);
      for (let attempt = 1; ; attempt++) {
        try {
          return await runBatch(pool, queries);
        } catch (error) {
          if (isGuardFailure(error)) throw new GuardFailed();
          if (attempt >= attemptsFor(error)) throw error;
          await sleep(Math.random() * Math.min(10 * 2 ** attempt, 500));
        }
      }
    },
    close: () => pool.end(),
  };
}

async function runBatch(pool: pg.Pool, queries: pg.QueryConfig[]): Promise<SqlResult[]> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    const results: SqlResult[] = [];
    for (const query of queries) {
      const { rows, command, rowCount } = await client.query(query);
      const isWrite = command === "INSERT" || command === "UPDATE" || command === "DELETE";
      results.push({ rows, changes: isWrite ? (rowCount ?? 0) : 0 });
    }
    await client.query("COMMIT");
    return results;
  } catch (error) {
    await client.query("ROLLBACK").catch((failure: Error) => {
      broken = failure;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

/**
 * `?` becomes `$1::type`, except inside quotes. Postgres guesses the type of a bare parameter from
 * its surroundings and gives up on `? IS NULL` or `? = ?`, so each one states the type its value
 * has. NULL is written out because it must fit a column of any type.
 */
export function toPostgres({ sql, params = [] }: Statement): pg.QueryConfig {
  const values: SqlValue[] = [];
  let next = 0;
  const text = sql.replace(/'[^']*'|"[^"]*"|\?/g, (match) => {
    if (match !== "?") return match;
    if (next >= params.length) throw new Error(`More ? than parameters in: ${sql}`);
    const value = params[next++] as SqlValue;
    if (value === null) return "NULL";
    values.push(value);
    const type =
      typeof value === "string" ? "text" : Number.isInteger(value) ? "bigint" : "double precision";
    return `$${values.length}::${type}`;
  });
  if (next !== params.length) throw new Error(`More parameters than ? in: ${sql}`);
  return { text, values };
}

const isGuardFailure = (error: unknown) =>
  error instanceof pg.DatabaseError && error.code === "23514" && error.table === "guards";

/** How often a batch may run when it fails like this. Each run sees what others have committed. */
function attemptsFor(error: unknown): number {
  switch (error instanceof pg.DatabaseError && error.code) {
    case "40001": // serialization failure
    case "40P01": // deadlock
      return 20;
    // Two batches passed their guards and inserted the same key, or both found no table and created
    // it. Next time the loser sees the winner's work, as if they had run in turn. A real duplicate
    // fails the same way again.
    case "23505": // unique violation
    case "42P07": // duplicate table
    case "42710": // duplicate object: the type that comes with a table
      return 3;
    default:
      return 1;
  }
}
