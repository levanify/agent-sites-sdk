import type { ArchivedDocument } from "@agent-sites/format";
import { Effect, Layer, Option, Stream } from "effect";
import { attribute, requireScope } from "../actors.ts";
import { Data, type DataContext, type DataService } from "../contracts.ts";
import { all, first, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import { SiteData, type Sql, type SqlResult } from "../ports.ts";
import { storedBy } from "../stored.ts";
import { canAccess, denied, isDeclared, isEditor, rulesOf, undeclared } from "./access.ts";
import { type DocumentRow, parsedData, toDocument } from "./documents.ts";
import { ID } from "./fields.ts";
import { importDocuments, STAGING } from "./import.ts";
import { compileQuery, type PageRow } from "./query.ts";
import { writeDocuments } from "./write.ts";

export { canAccess } from "./access.ts";

const EXPORT_PAGE = 50;

const make = Effect.gen(function* () {
  const siteData = yield* SiteData;
  const dbOf = (ctx: DataContext) => siteData.of(ctx.siteId);

  const service: DataService = {
    get: Effect.fn("Data.get")(function* (ctx, collection, id) {
      yield* Effect.fromResult(requireScope(ctx.actor, "read"));
      const row =
        ID.test(id) && ID.test(collection)
          ? yield* first<DocumentRow>(
              dbOf(ctx),
              sql`SELECT * FROM documents WHERE site_id = ${ctx.siteId} AND collection = ${collection} AND id = ${id}`,
            )
          : null;
      if (!row || !canAccess(rulesOf(ctx, collection).read, ctx, row.author_id))
        return yield* refuse(
          "not_found",
          `There is no document "${id}" in "${collection}", or you may not see it.`,
          { collection, id },
        );
      return toDocument(row, idOf(ctx));
    }),

    query: Effect.fn("Data.query")(function* (ctx, collection, query) {
      yield* checkReadable(ctx, collection);
      const seesAll = canAccess(rulesOf(ctx, collection).read, ctx, "someone else");
      const author = seesAll ? null : idOf(ctx);
      const compiled = yield* compileQuery(ctx.siteId, collection, query, author);
      // One batch, so that the total and the page describe the same moment.
      const [page, total] = (yield* run(dbOf(ctx), [compiled.page, compiled.total])) as [
        SqlResult<unknown>,
        SqlResult<unknown>,
      ] as [SqlResult<PageRow>, SqlResult<{ n: number }>];
      const rows = page.rows.slice(0, compiled.limit);
      const last = rows.at(-1);
      return {
        documents: rows.map((row) => toDocument(row, idOf(ctx))),
        nextCursor: last && last.found > rows.length ? compiled.cursorAfter(last) : null,
        total: total.rows[0]?.n ?? 0,
      };
    }),

    write: Effect.fn("Data.write")(function* (ctx, writes) {
      return yield* writeDocuments(dbOf(ctx), ctx, writes);
    }),

    revision: Effect.fn("Data.revision")(function* (ctx, collection) {
      yield* checkReadable(ctx, collection);
      const row = yield* first<{ revision: number }>(
        dbOf(ctx),
        sql`SELECT revision FROM collections WHERE site_id = ${ctx.siteId} AND collection = ${collection}`,
      );
      return row?.revision ?? 0;
    }),

    /** Counts what the reader may see, so it tells no more than a query would. */
    stats: Effect.fn("Data.stats")(function* (ctx) {
      yield* Effect.fromResult(requireScope(ctx.actor, "read"));
      const rows = yield* all<{ collection: string; documents: number; own: number }>(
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
    }),

    exportAll: (ctx, collection) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* Effect.fromResult(requireScope(ctx.actor, "read"));
          if (!isEditor(ctx))
            return yield* refuse(
              "forbidden",
              "Only editors and owners can export data. Ask the site's owner for the editor role.",
            );
          if (!ID.test(collection)) return yield* undeclared(collection);
          return Stream.paginate("", (after) =>
            Effect.map(
              all<DocumentRow>(
                dbOf(ctx),
                sql`SELECT * FROM documents WHERE site_id = ${ctx.siteId} AND collection = ${collection} AND id > ${after} ORDER BY id LIMIT ${EXPORT_PAGE}`,
              ),
              (rows) => {
                const last = rows.length < EXPORT_PAGE ? undefined : rows.at(-1);
                return [rows.map(toArchived), Option.fromNullishOr(last?.id)] as const;
              },
            ),
          );
        }),
      ),

    importAll: Effect.fn("Data.importAll")(function* (ctx, collection, documents) {
      yield* importDocuments(dbOf(ctx), ctx, collection, documents);
    }),
  };
  return service;
});

export const dataLayer = Layer.effect(Data, make);

function toArchived(row: DocumentRow): ArchivedDocument {
  const by = storedBy(row.attribution);
  return {
    id: row.id,
    data: parsedData(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    origin: by.origin,
    outside: row.outside === 1,
    ...(by.origin === "source" && { source: by.id.slice("source:".length) }),
  };
}

const idOf = (ctx: DataContext) => attribute(ctx.actor, ctx.membership).id;

/** Fails unless the reader may see at least their own documents in the collection. */
const checkReadable = Effect.fnUntraced(function* (ctx: DataContext, collection: string) {
  yield* Effect.fromResult(requireScope(ctx.actor, "read"));
  if (!isDeclared(ctx, collection) && !(isEditor(ctx) && ID.test(collection)))
    return yield* undeclared(collection);
  const { read } = rulesOf(ctx, collection);
  if (!canAccess(read, ctx, null)) return yield* denied("read", collection, read);
});

/** Erase everything stored for a site, for when it is deleted for good. Safe to repeat. */
export const purgeSiteData = (db: Sql, siteId: string): Effect.Effect<void> =>
  Effect.asVoid(
    run(db, [
      sql`DELETE FROM document_fields WHERE site_id = ${siteId}`,
      sql`DELETE FROM documents WHERE site_id = ${siteId}`,
      sql`DELETE FROM collections WHERE site_id = ${siteId}`,
      sql`DELETE FROM write_limits WHERE site_id = ${siteId}`,
    ]),
  );
