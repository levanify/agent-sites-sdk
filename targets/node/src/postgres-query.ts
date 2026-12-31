import type { SqlValue, Statement } from "@agent-sites/core";

export interface Query {
  text: string;
  values: SqlValue[];
}

/**
 * `?` becomes `$1::type`, except inside quotes. Postgres guesses the type of a bare parameter from
 * its surroundings and gives up on `? IS NULL` or `? = ?`, so each one states the type its value
 * has. NULL is written out because it must fit a column of any type.
 */
export function toPostgres({ sql, params = [] }: Statement): Query {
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
