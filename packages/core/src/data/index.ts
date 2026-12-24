import { attribute, requireScope } from "../actors.ts";
import type { Attribution, DataContext, DataService } from "../contracts.ts";
import { all, first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Sql, SqlResult } from "../ports.ts";
import { canAccess, denied, isDeclared, isEditor, rulesOf, undeclared } from "./access.ts";
import { type DocumentRow, parsedData, toDocument } from "./documents.ts";
import { ID } from "./fields.ts";
import { importDocuments, STAGING } from "./import.ts";
import { compileQuery, type PageRow } from "./query.ts";
import { writeDocuments } from "./write.ts";

export { canAccess } from "./access.ts";

const EXPORT_PAGE = 50;

export function createData({ ports }: Context): DataService {
  const dbOf = (ctx: DataContext) => ports.siteData(ctx.siteId);

  return {
    async get(ctx, collection, id) {
      requireScope(ctx.actor, "read");
      const row =
        ID.test(id) && ID.test(collection)
          ? await first<DocumentRow>(
              dbOf(ctx),
              sql`SELECT * FROM documents WHERE site_id = ${ctx.siteId} AND collection = ${collection} AND id = ${id}`,
            )
          : null;
      if (!row || !canAccess(rulesOf(ctx, collection).read, ctx, row.author_id))
        throw new SiteError(
          "not_found",
          `There is no document "${id}" in "${collection}", or you may not see it.`,
          { collection, id },
        );
      return toDocument(row, idOf(ctx));
    },

    async query(ctx, collection, query) {
      checkReadable(ctx, collection);
      const seesAll = canAccess(rulesOf(ctx, collection).read, ctx, "someone else");
      const compiled = await compileQuery(
        ctx.siteId,
        collection,
        query,
        seesAll ? null : idOf(ctx),
      );
      // One batch, so that the total and the page describe the same moment.
      const [page, total] = (await dbOf(ctx).batch([compiled.page, compiled.total])) as [
        SqlResult<PageRow>,
        SqlResult<{ n: number }>,
      ];
      const rows = page.rows.slice(0, compiled.limit);
      const last = rows.at(-1);
      return {
        documents: rows.map((row) => toDocument(row, idOf(ctx))),
        nextCursor: last && last.found > rows.length ? compiled.cursorAfter(last) : null,
        total: total.rows[0]?.n ?? 0,
      };
    },

    write: (ctx, writes) => writeDocuments(ports, ctx, writes),

    async revision(ctx, collection) {
      checkReadable(ctx, collection);
      const row = await first<{ revision: number }>(
        dbOf(ctx),
        sql`SELECT revision FROM collections WHERE site_id = ${ctx.siteId} AND collection = ${collection}`,
      );
      return row?.revision ?? 0;
    },

    /** Counts what the reader may see, so it tells no more than a query would. */
    async stats(ctx) {
      requireScope(ctx.actor, "read");
      const rows = await all<{ collection: string; documents: number; own: number }>(
        dbOf(ctx),
        sql`SELECT collection, COUNT(*) AS documents,
            COUNT(CASE WHEN author_id = ${idOf(ctx)} THEN 1 END) AS own
          FROM documents WHERE site_id = ${ctx.siteId} GROUP BY collection`,
      );
      const stored = new Map(rows.map((row) => [row.collection, row]));
      const left = [...stored.keys()]
        .filter((collection) => !isDeclared(ctx, collection) && !collection.includes(STAGING))
        .sort();
      return [...Object.keys(ctx.manifest.collections), ...left]
        .filter((collection) => canAccess(rulesOf(ctx, collection).read, ctx, null))
        .map((collection) => {
          const seesAll = canAccess(rulesOf(ctx, collection).read, ctx, "someone else");
          return {
            collection,
            documents: stored.get(collection)?.[seesAll ? "documents" : "own"] ?? 0,
            undeclared: !isDeclared(ctx, collection),
          };
        });
    },

    async *exportAll(ctx, collection) {
      requireScope(ctx.actor, "read");
      if (!isEditor(ctx))
        throw new SiteError(
          "forbidden",
          "Only editors and owners can export data. Ask the site's owner for the editor role.",
        );
      if (!ID.test(collection)) throw undeclared(collection);
      for (let after = ""; ; ) {
        const rows: DocumentRow[] = await all<DocumentRow>(
          dbOf(ctx),
          sql`SELECT * FROM documents WHERE site_id = ${ctx.siteId} AND collection = ${collection} AND id > ${after} ORDER BY id LIMIT ${EXPORT_PAGE}`,
        );
        for (const row of rows) {
          const by = JSON.parse(row.attribution) as Attribution;
          yield {
            id: row.id,
            data: parsedData(row),
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            origin: by.origin,
            outside: row.outside === 1,
            ...(by.origin === "source" && { source: by.id.slice("source:".length) }),
          };
        }
        const last = rows.at(-1);
        if (!last || rows.length < EXPORT_PAGE) return;
        after = last.id;
      }
    },

    importAll: (ctx, collection, documents) =>
      importDocuments(dbOf(ctx), ctx, collection, documents),
  };
}

const idOf = (ctx: DataContext) => attribute(ctx.actor, ctx.membership).id;

/** Throws unless the reader may see at least their own documents in the collection. */
function checkReadable(ctx: DataContext, collection: string): void {
  requireScope(ctx.actor, "read");
  if (!isDeclared(ctx, collection) && !(isEditor(ctx) && ID.test(collection)))
    throw undeclared(collection);
  const { read } = rulesOf(ctx, collection);
  if (!canAccess(read, ctx, null)) throw denied("read", collection, read);
}

/** Erase everything stored for a site, for when it is deleted for good. Safe to repeat. */
export async function purgeSiteData(db: Sql, siteId: string): Promise<void> {
  await db.batch([
    sql`DELETE FROM document_fields WHERE site_id = ${siteId}`,
    sql`DELETE FROM documents WHERE site_id = ${siteId}`,
    sql`DELETE FROM collections WHERE site_id = ${siteId}`,
    sql`DELETE FROM write_limits WHERE site_id = ${siteId}`,
  ]);
}
