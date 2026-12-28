import { LIMITS } from "@agent-sites/format";
import { attribute, requireScope } from "../actors.ts";
import type { DataContext, ImportParts, KeptDocument } from "../contracts.ts";
import { all, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Sql, Statement } from "../ports.ts";
import { bumpRevision, type DocumentRow, insertDocuments } from "./documents.ts";
import { ID, toJson } from "./fields.ts";
import { checkId, isWithinLimit, siteFull } from "./write.ts";

/** No collection name contains it, so nothing under a staging name can be read or written. */
export const STAGING = "~";

/**
 * Replaces collections. The new documents are first stored in several batches under staging names, then
 * one batch swaps them all in. Until that batch commits, readers see the old collections whole; if
 * the server dies they keep seeing them, and the next import into the site clears the remains.
 *
 * So that a move loses nothing, documents are not checked against the schema, which may be younger
 * than they are, and the collections need not be declared.
 */
export async function importDocuments(
  db: Sql,
  ctx: DataContext,
  parts: ImportParts,
): Promise<void> {
  requireScope(ctx.actor, "write");
  if (ctx.membership !== "owner" && ctx.actor.kind !== "system")
    throw new SiteError("forbidden", "Only the site's owner can import data. Ask them to do it.");

  const { siteId } = ctx;
  const suffix = `${STAGING}${newId("")}`;
  const clear = (pattern: string) =>
    db.batch(removeWhere(sql`site_id = ${siteId} AND collection LIKE ${pattern}`));
  await clear(`%${STAGING}%`);
  try {
    const counts = await stage(db, siteId, suffix, parts);
    await guarded(
      db,
      [
        ...[...counts].flatMap(([collection, count]) => [
          guard(
            sql`(SELECT COUNT(*) FROM documents WHERE site_id = ${siteId} AND collection = ${collection + suffix}) = ${count}`,
          ),
          ...removeWhere(sql`site_id = ${siteId} AND collection = ${collection}`),
          bumpRevision(siteId, collection, 1),
          sql`UPDATE document_fields SET collection = ${collection}
            WHERE site_id = ${siteId} AND collection = ${collection + suffix}`,
          sql`UPDATE documents SET collection = ${collection}, rev =
              (SELECT revision FROM collections WHERE site_id = ${siteId} AND collection = ${collection})
            WHERE site_id = ${siteId} AND collection = ${collection + suffix}`,
        ]),
        guard(isWithinLimit(siteId)),
      ],
      () =>
        new SiteError(
          "conflict",
          "Another import, or many new documents, got in the way. The data is as it was. Import again.",
        ),
    );
  } catch (error) {
    // Only tidying: if this fails too, the next import does it.
    await clear(`%${suffix}`).catch(() => {});
    throw error;
  }
}

const TABLES = ["document_fields", "documents"];

const removeWhere = (condition: Statement): Statement[] =>
  TABLES.map((table) => ({ ...condition, sql: `DELETE FROM ${table} WHERE ${condition.sql}` }));

/** Stores the documents a batch at a time, never holding more than one. Returns how many by collection. */
async function stage(
  db: Sql,
  siteId: string,
  suffix: string,
  parts: ImportParts,
): Promise<Map<string, number>> {
  const ids = new Map<string, Set<string>>();
  let total = 0;
  for await (const { collection, documents } of parts) {
    if (!ID.test(collection))
      throw new SiteError("invalid", `"${collection}" cannot be the name of a collection.`);
    const seen = ids.get(collection) ?? new Set<string>();
    ids.set(collection, seen);
    let rows: DocumentRow[] = [];
    const flush = async () => {
      if (rows.length) await db.batch(await insertDocuments(siteId, collection + suffix, rows));
      rows = [];
    };
    for await (const document of documents) {
      const where = `${collection}, document ${seen.size + 1}`;
      const row = readArchived(document, where);
      if (seen.has(row.id))
        throw new SiteError("invalid", `${where}: the id "${row.id}" occurs twice.`);
      seen.add(row.id);
      if (++total > LIMITS.documentsPerSite) throw siteFull();
      rows.push(row);
      if (rows.length === BATCH) await flush();
    }
    await flush();
  }
  const stored = await all<{ collection: string; n: number }>(
    db,
    sql`SELECT collection, COUNT(*) AS n FROM documents WHERE site_id = ${siteId} GROUP BY collection`,
  );
  for (const { collection, n } of stored)
    if (!ids.has(collection) && !collection.includes(STAGING)) total += n;
  if (total > LIMITS.documentsPerSite) throw siteFull();
  return new Map([...ids].map(([collection, { size }]) => [collection, size]));
}

const BATCH = 50;

function readArchived(document: KeptDocument, where: string): DocumentRow {
  const { source } = document;
  const by =
    document.kept?.by ??
    attribute(
      { kind: "system", ...(source ? { reason: "source", source } : { reason: "import" }) },
      null,
    );
  checkId(document.id, where);
  return {
    id: document.id,
    rev: 1,
    data: toJson(document.data, where),
    value: document.data,
    author_id: document.kept?.authorId ?? by.id,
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
