/** Reading and writing the tables. No permissions here. */
import type { Attribution, Document } from "../contracts.ts";
import { sql } from "../db/sql.ts";
import type { SqlValue, Statement } from "../ports.ts";
import { indexedFields } from "./fields.ts";

export interface DocumentRow {
  id: string;
  rev: number;
  data: string;
  /** `data` parsed, when it is at hand: parsing large documents again takes longer than anything else. */
  value?: Record<string, unknown>;
  author_id: string;
  attribution: string;
  /** 0 or 1, see Document. */
  outside: number;
  created_at: string;
  updated_at: string;
}

export const parsedData = (row: DocumentRow): Record<string, unknown> =>
  row.value ?? JSON.parse(row.data);

/** `reader` is the attribution id of whoever is asking. */
export const toDocument = (row: DocumentRow, reader: string): Document => ({
  id: row.id,
  rev: row.rev,
  data: parsedData(row),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  by: JSON.parse(row.attribution) as Attribution,
  outside: row.outside === 1,
  mine: row.author_id === reader,
});

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

/** Joins SQL text and statements into one statement, parameters in order. */
export const join = (...parts: (string | Statement)[]): Statement => ({
  sql: parts.map((part) => (typeof part === "string" ? part : part.sql)).join(" "),
  params: parts.flatMap((part) => (typeof part === "string" ? [] : (part.params ?? []))),
});

/** `(?, ?), (?, ?)` */
const tuples = (rows: SqlValue[][]): Statement => ({
  sql: rows.map((row) => `(${row.map(() => "?").join(", ")})`).join(", "),
  params: rows.flat(),
});

/** Statements built from `ids`, as many as the parameter limit needs. */
export const eachIds = (ids: string[], build: (list: Statement) => Statement): Statement[] =>
  chunks(ids, 90).map((some) => build(tuples([some])));

export const removeDocuments = (siteId: string, collection: string, ids: string[]): Statement[] =>
  (["document_fields", "documents"] as const).flatMap((table) =>
    eachIds(ids, (list) =>
      join(
        `DELETE FROM ${table}`,
        sql`WHERE site_id = ${siteId} AND collection = ${collection} AND id IN`,
        list,
      ),
    ),
  );

/** The ids must be free: remove what they held first, in the same batch. */
export async function insertDocuments(
  siteId: string,
  collection: string,
  rows: DocumentRow[],
): Promise<Statement[]> {
  const fields = await Promise.all(
    rows.map(async (row) =>
      (await indexedFields(parsedData(row))).map(({ field, key }) => [
        siteId,
        collection,
        field,
        key,
        row.id,
      ]),
    ),
  );
  const documents = rows.map((row) => [
    siteId,
    collection,
    row.id,
    row.rev,
    row.data,
    row.author_id,
    row.attribution,
    row.outside,
    row.created_at,
    row.updated_at,
  ]);
  return [
    ...chunks(documents, 10).map((some) =>
      join(
        `INSERT INTO documents (site_id, collection, id, rev, data, author_id, attribution, outside, created_at, updated_at) VALUES`,
        tuples(some),
      ),
    ),
    ...chunks(fields.flat(), 19).map((some) =>
      join(
        `INSERT INTO document_fields (site_id, collection, field, value, id) VALUES`,
        tuples(some),
      ),
    ),
  ];
}

/**
 * Raises the collection's revision by the number of writes. It is never below any rev ever given to
 * a document in the collection, so new documents start above it and no rev is used twice for an id.
 */
export const bumpRevision = (siteId: string, collection: string, writes: number) =>
  sql`INSERT INTO collections (site_id, collection, revision)
    VALUES (${siteId}, ${collection}, ${writes})
    ON CONFLICT (site_id, collection) DO UPDATE SET revision = collections.revision + ${writes}
    RETURNING revision`;
