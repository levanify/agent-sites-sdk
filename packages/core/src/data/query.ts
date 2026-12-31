/** Turns a Query into SQL. */
import { LIMITS, parseJson } from "@agent-sites/format";
import { Effect, Result } from "effect";
import type { Condition, Query, Scalar } from "../contracts.ts";
import { sql } from "../db/sql.ts";
import { refuse, type SiteError } from "../errors.ts";
import type { Statement } from "../ports.ts";
import { dateOf } from "../time.ts";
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

/** Fields kept in columns of `documents`. */
const TIMES = new Map([
  ["createdAt", "created_at"],
  ["updatedAt", "updated_at"],
]);

/** A page ends with the document that reaches this, so that no answer gets huge. */
const PAGE_BYTES = 4_000_000;

/** ISO 8601. Without a time zone it is UTC, as the stored times are. */
const MOMENT = /^\d{4}(-\d\d(-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?)?)?)?$/;

const invalid = (message: string) => refuse("invalid", message);

export interface PageRow extends DocumentRow {
  sort_key: string;
  /** Matches from the cursor on, counted up to one more than `limit`. */
  found: number;
}

export interface CompiledQuery {
  /** PageRows. May be one more than `limit`, or fewer when the documents are large. */
  page: Statement;
  total: Statement;
  limit: number;
  cursorAfter(row: PageRow): string;
}

/** `authorId` limits the result to what that author created. */
export const compileQuery = Effect.fnUntraced(function* (
  siteId: string,
  collection: string,
  query: Query,
  authorId: string | null,
): Effect.fn.Return<CompiledQuery, SiteError> {
  const { where = {}, orderBy = "createdAt", direction = "asc", limit = 50, cursor } = query;
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.pageSize)
    return yield* invalid(
      `"limit" must be a whole number from 1 to ${LIMITS.pageSize}. Use "cursor" for more.`,
    );
  if (direction !== "asc" && direction !== "desc")
    return yield* invalid(`"direction" must be "asc" or "desc".`);
  if (typeof where !== "object" || where === null || Array.isArray(where))
    return yield* invalid(
      `"where" must be an object such as { "day": 2, "votes": { "gte": 10 } }.`,
    );
  const conditions = Object.entries(where);
  if (conditions.length > LIMITS.filtersPerQuery)
    return yield* invalid(`"where" can name at most ${LIMITS.filtersPerQuery} fields.`);
  if (!isField(orderBy)) return yield* badField;

  const filters = yield* Effect.forEach(
    conditions,
    ([field, condition]) =>
      isField(field)
        ? Effect.map(readCondition(field, condition), (comparisons) => ({ field, comparisons }))
        : badField,
    { concurrency: 1 },
  );

  // `d` is the documents, or the index rows of one "equals" filter, which are far fewer. It never
  // joins the two: a planner without good statistics can turn a join into a quadratic scan.
  const [equal] = filters.flatMap(({ field, comparisons }) =>
    comparisons.flatMap(({ equalTo }) =>
      equalTo && equalTo !== NULL_KEY && !TIMES.has(field) ? { field, key: equalTo } : [],
    ),
  );
  const documentColumn = (name: string): Statement =>
    equal
      ? {
          sql: `(SELECT o.${name} FROM documents o WHERE o.site_id = ? AND o.collection = ? AND o.id = d.id)`,
          params: [siteId, collection],
        }
      : { sql: `d.${name}` };
  const readField = (field: string): Statement => {
    const time = TIMES.get(field);
    if (time) return documentColumn(time);
    return field === equal?.field ? { sql: "d.value" } : fieldValue(siteId, collection, field);
  };
  const candidates = (...columns: Statement[]) =>
    join(
      "SELECT d.id",
      ...filters.flatMap(({ field }, index) => [",", readField(field), `AS f${index}`]),
      ...columns,
      `FROM ${equal ? "document_fields" : "documents"} d`,
      sql`WHERE d.site_id = ${siteId} AND d.collection = ${collection}`,
      equal ? { sql: "AND d.field = ? AND d.value = ?", params: [equal.field, equal.key] } : "",
      authorId === null
        ? ""
        : join("AND", documentColumn("author_id"), { sql: "= ?", params: [authorId] }),
    );
  const matches = join(
    "1 = 1",
    ...filters.flatMap(({ comparisons }, index) =>
      comparisons.flatMap((comparison) => ["AND", comparison.on(`d.f${index}`)]),
    ),
  );

  const key = TIMES.has(orderBy) ? "d.sort_value" : `substr(d.sort_value, 1, ${SORT_KEY_LENGTH})`;
  const after =
    cursor === undefined ? null : yield* Effect.fromResult(readCursor(cursor, orderBy, direction));
  const past = direction === "asc" ? ">" : "<";
  return {
    // Ids first, then sizes, then contents, so that no step carries more documents than it must.
    page: join(
      `WITH page AS (SELECT d.id, ${key} AS sort_key FROM (`,
      candidates(join(",", readField(orderBy), "AS sort_value")),
      ") AS d WHERE",
      matches,
      after ? { sql: `AND (${key}, d.id) ${past} (?, ?)`, params: after } : "",
      `ORDER BY sort_key ${direction}, d.id ${direction} LIMIT ${limit + 1}),
      sized AS (SELECT page.id, page.sort_key, COUNT(*) OVER () AS found,
          SUM(octet_length(d.data)) OVER (ORDER BY page.sort_key ${direction}, page.id ${direction}
            ROWS UNBOUNDED PRECEDING) - octet_length(d.data) AS bytes_before
        FROM page JOIN documents d ON d.id = page.id AND`,
      sql`d.site_id = ${siteId} AND d.collection = ${collection})`,
      `SELECT sized.sort_key, sized.found, d.id, d.rev, d.data, d.author_id, d.attribution, d.outside, d.created_at, d.updated_at
        FROM sized JOIN documents d ON d.id = sized.id AND`,
      sql`d.site_id = ${siteId} AND d.collection = ${collection}`,
      `WHERE sized.bytes_before < ${PAGE_BYTES}
        ORDER BY sized.sort_key ${direction}, sized.id ${direction}`,
    ),
    total: join("SELECT COUNT(*) AS n FROM (", candidates(), ") AS d WHERE", matches),
    limit,
    cursorAfter: (row) => writeCursor([orderBy, direction, row.sort_key, row.id]),
  };
});

/**
 * The value of a field in document `d`, for each document. With `field = ? AND id = d.id` a planner
 * without good statistics may walk every row of the field for every document, which is quadratic.
 * "The first row from here on" can only be read off document_fields_by_id. That row is the wanted
 * one, or belongs to something else when the document has no such field.
 */
const fieldValue = (siteId: string, collection: string, field: string): Statement => ({
  sql: `COALESCE((SELECT CASE WHEN f.id = d.id AND f.field = ? THEN f.value END
      FROM document_fields f
      WHERE f.site_id = ? AND f.collection = ? AND (f.id, f.field) >= (d.id, ?)
      ORDER BY f.id, f.field LIMIT 1), '${NULL_KEY}')`,
  params: [field, siteId, collection, field],
});

const isField = (field: unknown): field is string =>
  typeof field === "string" && field.length <= FIELD_NAME_LENGTH && isStorableText(field);

const badField = Effect.suspend(() =>
  Effect.fail(
    invalid(
      `Fields in "where" and "orderBy" are names of top-level fields, at most ${FIELD_NAME_LENGTH} characters long, or "createdAt" or "updatedAt".`,
    ),
  ),
);

interface Comparison {
  on(value: string): Statement;
  /** Set when the filter is "equals this key". */
  equalTo?: string;
}

const OPERATORS = new Map([
  ["eq", "="],
  ["ne", "<>"],
  ["gt", ">"],
  ["gte", ">="],
  ["lt", "<"],
  ["lte", "<="],
]);

const readCondition = Effect.fnUntraced(function* (
  field: string,
  condition: Condition,
): Effect.fn.Return<Comparison[], SiteError> {
  const time = TIMES.has(field);
  const operators: [string, unknown][] = isScalar(condition)
    ? [["eq", condition]]
    : Object.entries(condition ?? {});
  if (operators.length === 0) return yield* badCondition(field);
  return yield* Effect.forEach(
    operators,
    Effect.fnUntraced(function* ([name, operand]): Effect.fn.Return<Comparison, SiteError> {
      const isExact = name === "eq" || name === "ne" || name === "in";
      const keyOf = (value: unknown): Effect.Effect<string, SiteError> => {
        if (!isScalar(value) || (typeof value === "string" && !isStorableText(value)))
          return Effect.fail(badCondition(field));
        if (time) return Effect.fromResult(momentKey(field, value));
        return isExact ? exactKey(value) : Effect.succeed(sortKey(value));
      };
      if (name === "in") {
        if (!Array.isArray(operand) || operand.length > LIMITS.valuesPerInFilter)
          return yield* invalid(
            `"in" on "${field}" takes a list of at most ${LIMITS.valuesPerInFilter} values.`,
          );
        const keys = yield* Effect.forEach(operand as unknown[], keyOf, { concurrency: 1 });
        return { on: (value) => isOneOf(value, keys) };
      }
      const operator = OPERATORS.get(name);
      if (!operator) return yield* badCondition(field);
      const key = yield* keyOf(operand);
      return {
        on: (value) => ({
          sql: `${isExact || time ? value : `substr(${value}, 1, ${SORT_KEY_LENGTH})`} ${operator} ?`,
          params: [key],
        }),
        ...(name === "eq" && { equalTo: key }),
      };
    }),
    { concurrency: 1 },
  );
});

/** As times are stored: bare, and all written alike, so that their text sorts like the moments. */
function momentKey(field: string, value: Scalar): Result.Result<string, SiteError> {
  if (value === null) return Result.succeed(""); // Before all of them, as null is everywhere.
  const [text = "", , , time, , , zone] = MOMENT.exec(String(value)) ?? [];
  const moment = dateOf(time && !zone ? `${text}Z` : text);
  if (Number.isNaN(moment.getTime()) || typeof value !== "string")
    return Result.fail(
      invalid(
        `The condition on "${field}" must be a moment, such as "2027-01-15T08:00:00Z" or "2027-01-15".`,
      ),
    );
  return Result.succeed(moment.toISOString());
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

function readCursor(
  text: string,
  orderBy: string,
  direction: string,
): Result.Result<[string, string], SiteError> {
  const cursor = Result.try(() =>
    new TextDecoder().decode(Uint8Array.from(atob(text), (char) => char.charCodeAt(0))),
  ).pipe(Result.flatMap(parseJson), Result.getOrNull);
  if (
    Array.isArray(cursor) &&
    cursor.length === 4 &&
    cursor.every((part) => typeof part === "string" && isStorableText(part)) &&
    ID.test(cursor[3])
  ) {
    const [cursorOrder, cursorDirection, key, id] = cursor as Cursor;
    if (cursorOrder === orderBy && cursorDirection === direction) return Result.succeed([key, id]);
  }
  return Result.fail(
    invalid(
      `"cursor" must be a "nextCursor" from the same query, with the same "orderBy" and "direction". Leave it out to start again.`,
    ),
  );
}
