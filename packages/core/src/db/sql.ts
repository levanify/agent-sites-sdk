import type { SiteError } from "../errors.ts";
import type { Sql, SqlResult, SqlValue, Statement } from "../ports.ts";

/** Tagged template for a Statement: sql`SELECT * FROM sites WHERE id = ${id}` */
export function sql(strings: TemplateStringsArray, ...params: SqlValue[]): Statement {
  return { sql: strings.join("?"), params };
}

export async function all<Row>(db: Sql, statement: Statement): Promise<Row[]> {
  const [result] = (await db.batch([statement])) as SqlResult<Row>[];
  return (result as SqlResult<Row>).rows;
}

export async function first<Row>(db: Sql, statement: Statement): Promise<Row | null> {
  return (await all<Row>(db, statement))[0] ?? null;
}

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

/** Drivers throw this when the CHECK on `guards` fails, whatever their database calls that error. */
export class GuardFailed extends Error {
  override name = "GuardFailed";
}

/** Run a guarded batch; a failed guard becomes the error returned by `onFail`. */
export async function guarded(
  db: Sql,
  statements: Statement[],
  onFail: () => SiteError | Promise<SiteError>,
): Promise<SqlResult[]> {
  try {
    return await db.batch(statements);
  } catch (error) {
    if (error instanceof GuardFailed) throw await onFail();
    throw error;
  }
}

/** `IN (?, ?)` for as many values as there are. */
export const inList = (values: unknown[]) => `IN (${values.map(() => "?").join(", ")})`;

/** For lists too long for the parameters of one statement, or for one batch. */
export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}
