import { type ArchivedDocument, LIMITS } from "@agent-sites/format";
import { Effect, Result, Stream } from "effect";
import { attribute, requireScope } from "../actors.ts";
import type { DataContext } from "../contracts.ts";
import { first, guard, guarded, run, sql } from "../db/sql.ts";
import { refuse, type SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import { contained } from "../log.ts";
import type { Sql, Statement } from "../ports.ts";
import { dateOf } from "../time.ts";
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
export const importDocuments = Effect.fnUntraced(function* (
  db: Sql,
  ctx: DataContext,
  collection: string,
  documents: Stream.Stream<ArchivedDocument, SiteError>,
) {
  yield* Effect.fromResult(requireScope(ctx.actor, "write"));
  if (ctx.membership !== "owner" && ctx.actor.kind !== "system")
    return yield* refuse("forbidden", "Only the site's owner can import data. Ask them to do it.");
  if (!ID.test(collection))
    return yield* refuse("invalid", `"${collection}" cannot be the name of a collection.`);

  const { siteId } = ctx;
  const stagingPrefix = `${collection}${STAGING}`;
  const staging = newId(stagingPrefix);
  yield* run(
    db,
    removeWhere({
      // The length is written out: as a parameter it is a bigint, which Postgres' substr refuses.
      sql: `site_id = ? AND substr(collection, 1, ${stagingPrefix.length}) = ?`,
      params: [siteId, stagingPrefix],
    }),
  );
  const importing = Effect.gen(function* () {
    const count = yield* stage(db, siteId, collection, staging, documents);
    yield* guarded(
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
        Effect.fail(
          refuse(
            "conflict",
            `Another import of "${collection}", or many new documents, got in the way. The collection is as it was. Import again.`,
            { collection },
          ),
        ),
    );
  });
  yield* Effect.onError(importing, () =>
    // Only tidying: if this fails too, the next import does it.
    contained(
      `The rows of an unfinished import into ${siteId} were not removed`,
      run(db, removeWhere(sql`site_id = ${siteId} AND collection = ${staging}`)),
      undefined,
    ),
  );
});

const TABLES = ["document_fields", "documents"];

const removeWhere = (condition: Statement): Statement[] =>
  TABLES.map((table) => ({ ...condition, sql: `DELETE FROM ${table} WHERE ${condition.sql}` }));

/** Stores the documents a batch at a time, never holding more than one. Returns how many. */
const stage = Effect.fnUntraced(function* (
  db: Sql,
  siteId: string,
  collection: string,
  staging: string,
  documents: Stream.Stream<ArchivedDocument, SiteError>,
) {
  const others = yield* first<{ n: number }>(
    db,
    sql`SELECT COUNT(*) AS n FROM documents WHERE site_id = ${siteId} AND collection <> ${collection}`,
  );
  const room = LIMITS.documentsPerSite - (others?.n ?? 0);
  const seen = new Set<string>();
  const readNext = (document: ArchivedDocument): Result.Result<DocumentRow, SiteError> => {
    const where = `document ${seen.size + 1}`;
    const row = readArchived(document, where);
    if (Result.isFailure(row)) return row;
    const { id } = row.success;
    if (seen.has(id))
      return Result.fail(refuse("invalid", `${where}: the id "${id}" occurs twice.`));
    seen.add(id);
    return seen.size > room ? Result.fail(siteFull()) : row;
  };
  yield* documents.pipe(
    Stream.mapEffect((document) => Effect.fromResult(readNext(document))),
    Stream.grouped(BATCH),
    Stream.runForEach((rows) =>
      Effect.flatMap(insertDocuments(siteId, staging, [...rows]), (statements) =>
        run(db, statements),
      ),
    ),
  );
  return seen.size;
});

const BATCH = 50;

const readArchived = (
  document: ArchivedDocument,
  where: string,
): Result.Result<DocumentRow, SiteError> =>
  Result.gen(function* () {
    const { source } = document;
    const by = attribute(
      { kind: "system", ...(source ? { reason: "source", source } : { reason: "import" }) },
      null,
    );
    yield* checkId(document.id, where);
    return {
      id: document.id,
      rev: 1,
      data: yield* toJson(document.data, where),
      value: document.data,
      author_id: by.id,
      attribution: JSON.stringify(by),
      outside: document.outside === false ? 0 : 1,
      created_at: yield* readTime(document.createdAt, `${where}: "createdAt"`),
      updated_at: yield* readTime(document.updatedAt, `${where}: "updatedAt"`),
    };
  });

/** Always the same 24 characters, because times are compared as text. */
function readTime(text: string, where: string): Result.Result<string, SiteError> {
  const time = dateOf(text);
  const year = time.getUTCFullYear();
  return year >= 0 && year <= 9999
    ? Result.succeed(time.toISOString())
    : Result.fail(refuse("invalid", `${where} must be a time such as "2027-01-15T08:00:00.000Z".`));
}
