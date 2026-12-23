/** Turns a Query into SQL. */
import { LIMITS } from "@agent-sites/format";
import type { Condition, Query } from "../contracts.ts";
import { sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Statement } from "../ports.ts";
import { type DocumentRow, join } from "./documents.ts";
import {
  exactKey,
  FIELD_NAME_LENGTH,
  ID,
  isScalar,
  isStorableText,
  NULL_KEY,
  SORT_KEY_LENGTH,
  sortKey,
} from "./fields.ts";

const TIMES = new Map([
  ["createdAt", "d.created_at"],
  ["updatedAt", "d.updated_at"],
]);

const invalid = (message: string) => new SiteError("invalid", message);

export interface CompiledQuery {
  /** Rows of the page, and one more when there is a next page. */
  page: Statement;
  total: Statement;
  limit: number;
  cursorAfter(row: DocumentRow & { sort_key: string }): string;
}

/** `authorId` limits the result to what that author created. */
export async function compileQuery(
  siteId: string,
  collection: string,
  query: Query,
  authorId: string | null,
): Promise<CompiledQuery> {
  const { where = {}, orderBy = "createdAt", direction = "asc", limit = 50, cursor } = query;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.pageSize)
    throw invalid(
      `"limit" must be a whole number from 1 to ${LIMITS.pageSize}. Use "cursor" for more.`,
    );
  if (direction !== "asc" && direction !== "desc")
    throw invalid(`"direction" must be "asc" or "desc".`);
  if (typeof where !== "object" || where === null || Array.isArray(where))
    throw invalid(`"where" must be an object such as { "day": 2, "votes": { "gte": 10 } }.`);
  const conditions = Object.entries(where);
  if (conditions.length > LIMITS.filtersPerQuery)
    throw invalid(`"where" can name at most ${LIMITS.filtersPerQuery} fields.`);
  checkField(orderBy);

  const fieldJoin = (kind: "JOIN" | "LEFT JOIN", alias: string, field: string): Statement => ({
    sql: `${kind} document_fields ${alias} ON ${alias}.id = d.id AND ${alias}.site_id = ? AND ${alias}.collection = ? AND ${alias}.field = ?`,
    params: [siteId, collection, field],
  });

  const joins: Statement[] = [];
  const filters: Statement[] = [sql`d.site_id = ${siteId} AND d.collection = ${collection}`];
  if (authorId !== null) filters.push(sql`AND d.author_id = ${authorId}`);
  for (const [index, [field, condition]] of conditions.entries()) {
    checkField(field);
    const comparisons = await readCondition(field, condition);
    const time = TIMES.get(field);
    // A missing field is null. Only when null passes do documents without a row have to be kept;
    // otherwise a plain join lets the database start from the index.
    const nullPasses = comparisons.every((comparison) => comparison.passes(NULL_KEY));
    const alias = `f${index}`;
    if (!time) joins.push(fieldJoin(nullPasses ? "LEFT JOIN" : "JOIN", alias, field));
    const value =
      time ?? (nullPasses ? `COALESCE(${alias}.value, '${NULL_KEY}')` : `${alias}.value`);
    for (const comparison of comparisons) filters.push(join("AND", comparison.on(value)));
  }
  const matching = join(...joins, "WHERE", ...filters);

  let key = TIMES.get(orderBy);
  let sortJoin: Statement = { sql: "" };
  if (!key) {
    key = `substr(COALESCE(s.value, '${NULL_KEY}'), 1, ${SORT_KEY_LENGTH})`;
    sortJoin = fieldJoin("LEFT JOIN", "s", orderBy);
  }
  const after = cursor === undefined ? null : readCursor(cursor, orderBy, direction);
  const past = direction === "asc" ? ">" : "<";
  return {
    // The ids first, so that sorting does not carry whole documents along.
    page: join(
      `SELECT p.sort_key, d.id, d.rev, d.data, d.author_id, d.attribution, d.outside, d.created_at, d.updated_at
        FROM (SELECT d.id AS id, ${key} AS sort_key FROM documents d`,
      sortJoin,
      matching,
      after ? join("AND", { sql: `(${key}, d.id) ${past} (?, ?)`, params: after }) : "",
      `ORDER BY sort_key ${direction}, d.id ${direction} LIMIT ${limit + 1}) AS p
        JOIN documents d ON d.id = p.id AND`,
      sql`d.site_id = ${siteId} AND d.collection = ${collection}`,
      `ORDER BY p.sort_key ${direction}, p.id ${direction}`,
    ),
    total: join("SELECT COUNT(*) AS n FROM documents d", matching),
    limit,
    cursorAfter: (row) => writeCursor([orderBy, direction, row.sort_key, row.id]),
  };
}

function checkField(field: unknown): void {
  if (typeof field !== "string" || field.length > FIELD_NAME_LENGTH || !isStorableText(field))
    throw invalid(
      `Fields in "where" and "orderBy" are names of top-level fields, at most ${FIELD_NAME_LENGTH} characters long, or "createdAt" or "updatedAt".`,
    );
}

interface Comparison {
  on(value: string): Statement;
  passes(key: string): boolean;
}

const OPERATORS = new Map<string, { sql: string; holds: (a: string, b: string) => boolean }>([
  ["eq", { sql: "=", holds: (a, b) => a === b }],
  ["ne", { sql: "<>", holds: (a, b) => a !== b }],
  ["gt", { sql: ">", holds: (a, b) => a > b }],
  ["gte", { sql: ">=", holds: (a, b) => a >= b }],
  ["lt", { sql: "<", holds: (a, b) => a < b }],
  ["lte", { sql: "<=", holds: (a, b) => a <= b }],
]);

function readCondition(field: string, condition: Condition): Promise<Comparison[]> {
  const time = TIMES.has(field);
  const operators: [string, unknown][] = isScalar(condition)
    ? [["eq", condition]]
    : Object.entries(condition ?? {});
  if (operators.length === 0) throw badCondition(field);
  return Promise.all(
    operators.map(async ([name, operand]): Promise<Comparison> => {
      const isExact = name === "eq" || name === "ne" || name === "in";
      // Times are stored bare and are always strings, so any other type sorts before all of them.
      const keyOf = async (value: unknown) => {
        if (!isScalar(value) || (typeof value === "string" && !isStorableText(value)))
          throw badCondition(field);
        if (time) return typeof value === "string" ? value : "";
        return isExact ? exactKey(value) : sortKey(value);
      };
      if (name === "in") {
        if (!Array.isArray(operand) || operand.length > LIMITS.valuesPerInFilter)
          throw invalid(
            `"in" on "${field}" takes a list of at most ${LIMITS.valuesPerInFilter} values.`,
          );
        const keys = await Promise.all(operand.map(keyOf));
        return { on: (value) => isOneOf(value, keys), passes: (key) => keys.includes(key) };
      }
      const operator = OPERATORS.get(name);
      if (!operator) throw badCondition(field);
      const key = await keyOf(operand);
      return {
        on: (value) => ({
          sql: `${isExact || time ? value : `substr(${value}, 1, ${SORT_KEY_LENGTH})`} ${operator.sql} ?`,
          params: [key],
        }),
        passes: (other) => operator.holds(other, key),
      };
    }),
  );
}

const badCondition = (field: string) =>
  invalid(
    `The condition on "${field}" must be a string, number, boolean or null, or an object with one or more of eq, ne, gt, gte, lt, lte and in, such as { "gte": 10 }. Nested fields, objects and lists cannot be compared.`,
  );

/** One parameter however many values, because five filters of twenty would pass the limit of 100. */
function isOneOf(value: string, keys: string[]): Statement {
  if (keys.length === 0) return { sql: "1 = 0" };
  let at = 1;
  const positions = keys.map((key) => {
    const length = Array.from(key).length;
    at += length;
    return `(${at - length}, ${length})`;
  });
  return {
    sql: `${value} IN (SELECT substr(packed.keys, spot.column1, spot.column2)
      FROM (SELECT CAST(? AS TEXT) AS keys) AS packed, (VALUES ${positions.join(", ")}) AS spot)`,
    params: [keys.join("")],
  };
}

type Cursor = [orderBy: string, direction: string, key: string, id: string];

const writeCursor = (cursor: Cursor) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(cursor))));

function readCursor(text: string, orderBy: string, direction: string): [string, string] {
  let cursor: unknown;
  try {
    cursor = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(text), (char) => char.charCodeAt(0))),
    );
  } catch {
    cursor = null;
  }
  if (
    Array.isArray(cursor) &&
    cursor.length === 4 &&
    cursor.every((part) => typeof part === "string" && isStorableText(part)) &&
    ID.test(cursor[3])
  ) {
    const [cursorOrder, cursorDirection, key, id] = cursor as Cursor;
    if (cursorOrder === orderBy && cursorDirection === direction) return [key, id];
  }
  throw invalid(
    `"cursor" must be a "nextCursor" from the same query, with the same "orderBy" and "direction". Leave it out to start again.`,
  );
}
