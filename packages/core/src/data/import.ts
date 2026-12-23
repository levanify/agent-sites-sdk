import { type ArchivedDocument, LIMITS } from "@agent-sites/format";
import { attribute, requireScope } from "../actors.ts";
import type { DataContext } from "../contracts.ts";
import { first, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Sql, Statement } from "../ports.ts";
import { isDeclared, undeclared } from "./access.ts";
import { bumpRevision, chunks, type DocumentRow, insertDocuments } from "./documents.ts";
import { toJson } from "./fields.ts";
import { checkId, isWithinLimit, siteFull } from "./write.ts";

/** No collection name contains it, so nothing under a staging name can be read or written. */
export const STAGING = "~";

/**
 * Replaces a collection. The new documents are first stored in several batches under a staging name,
 * then one batch swaps them in. Until that batch commits, readers see the old collection whole; if
 * the import dies they keep seeing it, and the next import of the collection clears the remains.
 *
 * Documents are not checked against the schema: they may be older than it, and an export must fit
 * any host.
 */
export async function importDocuments(
  db: Sql,
  ctx: DataContext,
  collection: string,
  documents: ArchivedDocument[],
): Promise<void> {
  requireScope(ctx.actor, "write");
  if (ctx.role !== "owner" && ctx.actor.kind !== "system")
    throw new SiteError("forbidden", "Only the site's owner can import data. Ask them to do it.");
  if (!isDeclared(ctx, collection)) throw undeclared(collection);
  const rows = readArchive(documents);

  const { siteId } = ctx;
  const stagingPrefix = `${collection}${STAGING}`;
  const staging = newId(stagingPrefix);
  const isStaging: Statement = {
    // The length is written out: as a parameter it is a bigint, which Postgres' substr refuses.
    sql: `site_id = ? AND substr(collection, 1, ${stagingPrefix.length}) = ?`,
    params: [siteId, stagingPrefix],
  };
  await db.batch(
    ["document_fields", "documents"].map((table) => ({
      ...isStaging,
      sql: `DELETE FROM ${table} WHERE ${isStaging.sql}`,
    })),
  );
  const others = await first<{ n: number }>(
    db,
    sql`SELECT COUNT(*) AS n FROM documents WHERE site_id = ${siteId} AND collection <> ${collection}`,
  );
  if ((others?.n ?? 0) + rows.length > LIMITS.documentsPerSite) throw siteFull();

  for (const some of chunks(rows, 50)) await db.batch(await insertDocuments(siteId, staging, some));

  await guarded(
    db,
    [
      guard(
        sql`(SELECT COUNT(*) FROM documents WHERE site_id = ${siteId} AND collection = ${staging}) = ${rows.length}`,
      ),
      ...["document_fields", "documents"].flatMap((table) => [
        {
          sql: `DELETE FROM ${table} WHERE site_id = ? AND collection = ?`,
          params: [siteId, collection],
        },
        {
          sql: `UPDATE ${table} SET collection = ? WHERE site_id = ? AND collection = ?`,
          params: [collection, siteId, staging],
        },
      ]),
      bumpRevision(siteId, collection),
      guard(isWithinLimit(siteId)),
    ],
    () =>
      new SiteError(
        "conflict",
        `Another import of "${collection}", or many new documents, got in the way. The collection is as it was. Import again.`,
        { collection },
      ),
  );
}

function readArchive(documents: ArchivedDocument[]): DocumentRow[] {
  const by = attribute({ kind: "system", reason: "import" }, null);
  const seen = new Set<string>();
  return documents.map((document, index) => {
    const where = `document ${index + 1}`;
    checkId(document.id, where);
    if (seen.has(document.id))
      throw new SiteError("invalid", `${where}: the id "${document.id}" occurs twice.`);
    seen.add(document.id);
    return {
      id: document.id,
      rev: 1,
      data: toJson(document.data, where),
      author_id: by.id,
      attribution: JSON.stringify(by),
      outside: document.outside === false ? 0 : 1,
      created_at: readTime(document.createdAt, `${where}: "createdAt"`),
      updated_at: readTime(document.updatedAt, `${where}: "updatedAt"`),
    };
  });
}

/** Always the same 24 characters, because times are compared as text. */
function readTime(text: string, where: string): string {
  const time = new Date(text);
  const year = time.getUTCFullYear();
  if (!(year >= 0 && year <= 9999))
    throw new SiteError("invalid", `${where} must be a time such as "2027-01-15T08:00:00.000Z".`);
  return time.toISOString();
}
