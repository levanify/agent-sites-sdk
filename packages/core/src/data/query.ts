/** Turns a Query into SQL. */
import { LIMITS } from "@agent-sites/format";
import type { Condition, Query } from "../contracts.ts";
import { inList, sql } from "../db/sql.ts";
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

/** Fields kept in columns of `documents`. */
const TIMES = new Map([
  ["createdAt", "created_at"],
  ["updatedAt", "updated_at"],
]);

/** A page ends with the document that reaches this, so that no answer gets huge. */
const PAGE_BYTES = 4_000_000;

const invalid = (message: string) => new SiteError("invalid", message);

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

  const filters = await Promise.all(
    conditions.map(async ([field, condition]) => {
      checkField(field);
      return { field, comparisons: await readCondition(field, condition) };
    }),
  );

  const [equal] = filters.flatMap(({ field, comparisons }) =>
    comparisons.flatMap(({ equalTo }) =>
      equalTo && equalTo !== NULL_KEY && !TIMES.has(field) ? { field, key: equalTo } : [],
    ),
  );
  const candidates = (order?: string) => {
    const columns = filters.map(({ field }, index) => ({ field, name: `f${index}` }));
    if (order) columns.push({ field: order, name: "sort_value" });
    return equal
      ? candidatesAmong(equal, siteId, collection, columns, authorId)
      : allCandidates(siteId, collection, columns, authorId);
  };
  const matches = join(
    "1 = 1",
    ...filters.flatMap(({ comparisons }, index) =>
      comparisons.flatMap((comparison) => ["AND", comparison.on(`d.f${index}`)]),
    ),
  );

  const key = TIMES.has(orderBy) ? "d.sort_value" : `substr(d.sort_value, 1, ${SORT_KEY_LENGTH})`;
  const after = cursor === undefined ? null : readCursor(cursor, orderBy, direction);
  const past = direction === "asc" ? ">" : "<";
  return {
    // Ids first, then sizes, then contents, so that no step carries more documents than it must.
    page: join(
      `WITH page AS (SELECT d.id, ${key} AS sort_key FROM (`,
      candidates(orderBy),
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
}

interface Column {
  field: string;
  name: string;
}

/**
 * Every document of the collection with the wanted columns. The rows of both tables are put under each
 * other and grouped, not joined: a planner without good statistics can turn a join into a quadratic
 * scan, and looking up each document's field by itself is slow on Postgres.
 */
function allCandidates(
  siteId: string,
  collection: string,
  columns: Column[],
  authorId: string | null,
): Statement {
  const own = authorId === null ? "" : sql`AND author_id = ${authorId}`;
  const isStored = ({ field }: Column) => !TIMES.has(field);
  if (!columns.some(isStored))
    return join(
      "SELECT id",
      ...columns.map(({ field, name }) => `, ${TIMES.get(field)} AS ${name}`),
      sql`FROM documents WHERE site_id = ${siteId} AND collection = ${collection}`,
      own,
    );
  const fields = [...new Set(columns.filter(isStored).map(({ field }) => field))];
  return join(
    "SELECT id",
    ...columns.flatMap((column) =>
      isStored(column)
        ? [
            sql`, COALESCE(MAX(CASE WHEN field = ${column.field} THEN value END),`,
            `'${NULL_KEY}') AS ${column.name}`,
          ]
        : [`, MAX(${TIMES.get(column.field)}) AS ${column.name}`],
    ),
    `FROM (SELECT id, created_at, updated_at, NULL AS field, NULL AS value FROM documents`,
    sql`WHERE site_id = ${siteId} AND collection = ${collection}`,
    own,
    "UNION ALL SELECT id, NULL, NULL, field, value FROM document_fields",
    sql`WHERE site_id = ${siteId} AND collection = ${collection}`,
    { sql: `AND field ${inList(fields)}`, params: fields },
    // The rows of a field know no author, so a document of someone else has only those.
    ") AS both_tables GROUP BY id HAVING MAX(created_at) IS NOT NULL",
  );
}

/** Starts from the index rows of one "equals" filter, which are far fewer, and looks up the rest. */
function candidatesAmong(
  equal: { field: string; key: string },
  siteId: string,
  collection: string,
  columns: Column[],
  authorId: string | null,
): Statement {
  const ofDocument = (column: string): Statement => ({
    sql: `(SELECT o.${column} FROM documents o WHERE o.site_id = ? AND o.collection = ? AND o.id = d.id)`,
    params: [siteId, collection],
  });
  const fieldOf = (field: string): Statement => {
    const time = TIMES.get(field);
    if (time) return ofDocument(time);
    return field === equal.field ? { sql: "d.value" } : fieldValue(siteId, collection, field);
  };
  return join(
    "SELECT d.id",
    ...columns.flatMap(({ field, name }) => [",", fieldOf(field), `AS ${name}`]),
    sql`FROM document_fields d WHERE d.site_id = ${siteId} AND d.collection = ${collection}
      AND d.field = ${equal.field} AND d.value = ${equal.key}`,
    authorId === null ? "" : join("AND", ofDocument("author_id"), sql`= ${authorId}`),
  );
}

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

function checkField(field: unknown): void {
  if (typeof field !== "string" || field.length > FIELD_NAME_LENGTH || !isStorableText(field))
    throw invalid(
      `Fields in "where" and "orderBy" are names of top-level fields, at most ${FIELD_NAME_LENGTH} characters long, or "createdAt" or "updatedAt".`,
    );
}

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
        return { on: (value) => isOneOf(value, keys) };
      }
      const operator = OPERATORS.get(name);
      if (!operator) throw badCondition(field);
      const key = await keyOf(operand);
      return {
        on: (value) => ({
          sql: `${isExact || time ? value : `substr(${value}, 1, ${SORT_KEY_LENGTH})`} ${operator} ?`,
          params: [key],
        }),
        equalTo: name === "eq" ? key : undefined,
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
