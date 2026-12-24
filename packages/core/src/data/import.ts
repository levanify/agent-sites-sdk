import { type ArchivedDocument, LIMITS } from "@agent-sites/format";
import { attribute, requireScope } from "../actors.ts";
import type { DataContext } from "../contracts.ts";
import { first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Sql, Statement } from "../ports.ts";
import { bumpRevision, type DocumentRow, insertDocuments } from "./documents.ts";
import { ID, toJson } from "./fields.ts";
import { checkId, isWithinLimit, siteFull } from "./write.ts";

/** No collection name contains it, so nothing under a staging name can be read or written. */
export const STAGING = "~";

/**
 * Replaces a collection. The new documents are first stored in several batches under a staging name,
 * then one batch swaps them in. Until that batch commits, readers see the old collection whole; if
 * the server dies they keep seeing it, and the next import of the collection clears the remains.
 *
 * So that a move loses nothing, documents are not checked against the schema, which may be younger
 * than they are, and the collection need not be declared.
 */
export async function importDocuments(
  db: Sql,
  ctx: DataContext,
  collection: string,
  documents: Iterable<ArchivedDocument> | AsyncIterable<ArchivedDocument>,
): Promise<void> {
  requireScope(ctx.actor, "write");
  if (ctx.membership !== "owner" && ctx.actor.kind !== "system")
    throw new SiteError("forbidden", "Only the site's owner can import data. Ask them to do it.");
  if (!ID.test(collection))
    throw new SiteError("invalid", `"${collection}" cannot be the name of a collection.`);

  const { siteId } = ctx;
  const stagingPrefix = `${collection}${STAGING}`;
  const staging = newId(stagingPrefix);
  await db.batch(
    removeWhere({
      // The length is written out: as a parameter it is a bigint, which Postgres' substr refuses.
      sql: `site_id = ? AND substr(collection, 1, ${stagingPrefix.length}) = ?`,
      params: [siteId, stagingPrefix],
    }),
  );
  try {
    const count = await stage(db, siteId, collection, staging, documents);
    await guarded(
      db,
      [
        guard(
          sql`(SELECT COUNT(*) FROM documents WHERE site_id = ${siteId} AND collection = ${staging}) = ${count}`,
        ),
        ...removeWhere(sql`site_id = ${siteId} AND collection = ${collection}`),
        bumpRevision(siteId, collection, 1),
        sql`UPDATE document_fields SET collection = ${collection}
          WHERE site_id = ${siteId} AND collection = ${staging}`,
        sql`UPDATE documents SET collection = ${collection}, rev =
            (SELECT revision FROM collections WHERE site_id = ${siteId} AND collection = ${collection})
          WHERE site_id = ${siteId} AND collection = ${staging}`,
        guard(isWithinLimit(siteId)),
      ],
      () =>
        new SiteError(
          "conflict",
          `Another import of "${collection}", or many new documents, got in the way. The collection is as it was. Import again.`,
          { collection },
        ),
    );
  } catch (error) {
    // Only tidying: if this fails too, the next import does it.
    await db
      .batch(removeWhere(sql`site_id = ${siteId} AND collection = ${staging}`))
      .catch(() => {});
    throw error;
  }
}

const TABLES = ["document_fields", "documents"];

const removeWhere = (condition: Statement): Statement[] =>
  TABLES.map((table) => ({ ...condition, sql: `DELETE FROM ${table} WHERE ${condition.sql}` }));

/** Stores the documents a batch at a time, never holding more than one. Returns how many. */
async function stage(
  db: Sql,
  siteId: string,
  collection: string,
  staging: string,
  documents: Iterable<ArchivedDocument> | AsyncIterable<ArchivedDocument>,
): Promise<number> {
  const others = await first<{ n: number }>(
    db,
    sql`SELECT COUNT(*) AS n FROM documents WHERE site_id = ${siteId} AND collection <> ${collection}`,
  );
  const room = LIMITS.documentsPerSite - (others?.n ?? 0);
  const seen = new Set<string>();
  let rows: DocumentRow[] = [];
  for await (const document of documents) {
    const where = `document ${seen.size + 1}`;
    const row = readArchived(document, where);
    if (seen.has(row.id))
      throw new SiteError("invalid", `${where}: the id "${row.id}" occurs twice.`);
    seen.add(row.id);
    if (seen.size > room) throw siteFull();
    rows.push(row);
    if (rows.length === BATCH) {
      await db.batch(await insertDocuments(siteId, staging, rows));
      rows = [];
    }
  }
  if (rows.length) await db.batch(await insertDocuments(siteId, staging, rows));
  return seen.size;
}

const BATCH = 50;

function readArchived(document: ArchivedDocument, where: string): DocumentRow {
  const { source } = document;
  const by = attribute(
    { kind: "system", ...(source ? { reason: "source", source } : { reason: "import" }) },
    null,
  );
  checkId(document.id, where);
  return {
    id: document.id,
    rev: 1,
    data: toJson(document.data, where),
    value: document.data,
    author_id: by.id,
    attribution: JSON.stringify(by),
    outside: document.outside === false ? 0 : 1,
    created_at: readTime(document.createdAt, `${where}: "createdAt"`),
    updated_at: readTime(document.updatedAt, `${where}: "updatedAt"`),
  };
}

/** Always the same 24 characters, because times are compared as text. */
function readTime(text: string, where: string): string {
  const time = new Date(text);
  const year = time.getUTCFullYear();
  if (!(year >= 0 && year <= 9999))
    throw new SiteError("invalid", `${where} must be a time such as "2027-01-15T08:00:00.000Z".`);
  return time.toISOString();
}
