import { Data, Effect } from "effect";
import type { SiteError } from "../errors.ts";
import type { Sql, SqlResult, SqlValue, Statement } from "../ports.ts";

/** Tagged template for a Statement: sql`SELECT * FROM sites WHERE id = ${id}` */
export function sql(strings: TemplateStringsArray, ...params: SqlValue[]): Statement {
  return { sql: strings.join("?"), params };
}

/** Drivers fail with this when the CHECK on `guards` fails, whatever their database calls that. */
export class GuardFailed extends Data.TaggedError("GuardFailed") {}

/** For a batch without a guard, where a failed one is a bug. */
export const run = (db: Sql, statements: Statement[]): Effect.Effect<SqlResult[]> =>
  Effect.orDie(db.batch(statements));

export const all = <Row>(db: Sql, statement: Statement): Effect.Effect<Row[]> =>
  Effect.map(run(db, [statement]), ([result]) => (result as SqlResult<Row>).rows);

export const first = <Row>(db: Sql, statement: Statement): Effect.Effect<Row | null> =>
  Effect.map(all<Row>(db, statement), ([row]) => row ?? null);

/**
 * Fails the whole batch unless `condition` (a SQL boolean expression) holds. The `guards` table has
 * CHECK (ok = 1) and stays empty: a failed guard tries to insert a 0, a passing one inserts nothing.
 */
export function guard(condition: Statement): Statement {
  return {
    sql: `INSERT INTO guards (ok) SELECT 0 WHERE NOT (${condition.sql})`,
    params: condition.params ?? [],
  };
}

/** Runs a guarded batch. When a guard fails, `onFail` says what the caller hears. */
export const guarded = (
  db: Sql,
  statements: Statement[],
  onFail: () => Effect.Effect<never, SiteError>,
): Effect.Effect<SqlResult[], SiteError> =>
  Effect.catchTag(db.batch(statements), "GuardFailed", onFail);

/** For lists too long for the parameters of one statement, or for one batch. */
export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}
