import { LIMITS, schemaValidator, TooMuchWork, Work } from "@agent-sites/format";
import { attribute, requireScope } from "../actors.ts";
import type { DataContext, Document, DocumentData, Write } from "../contracts.ts";
import { chunks, first, GuardFailed, guard, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Ports, Sql, SqlResult, Statement } from "../ports.ts";
import { canAccess, denied, isDeclared, isEditor, rulesOf, undeclared } from "./access.ts";
import {
  bumpRevision,
  type DocumentRow,
  eachIds,
  insertDocuments,
  join,
  parsedData,
  removeDocuments,
  toDocument,
} from "./documents.ts";
import { ID, toJson, toText } from "./fields.ts";
import { limitStrangers } from "./limits.ts";

/** At least one of the writers racing for a document succeeds in each round, so this many can race. */
const ATTEMPTS = 20;

/**
 * Steps of handling documents in one call, about 0.5 s, so that no writes can stop a server. Without
 * it a hundred tiny updates of one large document are a hundred times reading and writing it all.
 */
const WRITE_WORK = 50_000_000;
/** Per character of JSON that is parsed, merged, written out and sent back. */
const JSON_COST = 5;

/**
 * The rev of a new document has to be above the collection's revision, which is only known once the
 * batch has run. Until then `rev` counts from there.
 */
type NextRow = DocumentRow & { isNew: boolean };

/** A document the batch touches: as it was read, and as the writes so far leave it. */
interface Touched {
  collection: string;
  id: string;
  before: DocumentRow | null;
  after: NextRow | null;
  /** How often it was written, which is as far as a new document's `rev` can have got. */
  writes: number;
}

/**
 * Works the writes out in memory on a snapshot, then stores the outcome in one batch that fails if
 * any of those documents changed since. In that case it starts over from what is there now, so an
 * update without `rev` never undoes someone else's change to other fields.
 */
export async function writeDocuments(
  ports: Ports,
  ctx: DataContext,
  input: Write[],
): Promise<(Document | null)[]> {
  requireScope(ctx.actor, "write");
  const writes = checkWrites(input);
  if (writes.length === 0) return [];
  const db = ports.siteData(ctx.siteId);
  await limitStrangers(ports, ctx, writes.length);
  const prepare = documentWriter(ctx);

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const touched = await readTouched(db, ctx.siteId, writes);
    let results: ReturnType<typeof applyWrite>[];
    try {
      results = writes.map((write, index) =>
        applyWrite(ctx, touched.get(keyOf(write)) as Touched, write, ports.now(), (...data) =>
          prepare(write, `writes[${index}]`, ...data),
        ),
      );
    } catch (error) {
      if (!(error instanceof TooMuchWork)) throw error;
      if (attempt > 0) break;
      throw new SiteError(
        "limit",
        "These writes take too much work together, so nothing was stored. Send fewer at a time, make the documents smaller, or make the schema of the collection simpler.",
      );
    }
    const groups = byCollection([...touched.values()]);
    let saved: SqlResult[];
    try {
      saved = await db.batch(await saveTouched(db, ctx.siteId, groups));
    } catch (error) {
      if (error instanceof GuardFailed) continue;
      throw error;
    }
    const start = new Map(
      groups.map(([collection, documents], index) => [
        collection,
        Number(saved[index]?.rows[0]?.revision) - countWrites(documents),
      ]),
    );
    return results.map(
      (result, index) =>
        result && {
          ...result.document,
          rev:
            result.document.rev +
            (result.isNew ? (start.get(writes[index]?.collection as string) ?? 0) : 0),
        },
    );
  }
  throw new SiteError(
    "conflict",
    "Too many others are writing to the same documents right now. Nothing was stored. Try again.",
  );
}

const countWrites = (documents: Touched[]) =>
  documents.reduce((sum, { writes }) => sum + writes, 0);

const keyOf = (write: { collection: string; id: string }) => `${write.collection} ${write.id}`;

/** `json` is the data as text, empty for a delete. */
type CheckedWrite = Write & { id: string; json: string };

/** Everything that can be said without looking at the site or its database. */
function checkWrites(writes: Write[]): CheckedWrite[] {
  if (writes.length > LIMITS.writesPerBatch)
    throw new SiteError(
      "limit",
      `At most ${LIMITS.writesPerBatch} writes at a time, not ${writes.length}. Send them in several calls.`,
      { limit: LIMITS.writesPerBatch },
    );
  return writes.map((write, index) => {
    const where = `writes[${index}]`;
    if (!["create", "update", "replace", "upsert", "delete"].includes(write.op))
      throw new SiteError(
        "invalid",
        `${where}: "op" must be create, update, replace, upsert or delete.`,
      );
    if (!ID.test(write.collection)) throw undeclared(write.collection);
    const id = write.op === "create" ? (write.id ?? newId("doc")) : write.id;
    checkId(id, where);
    if (write.op === "delete") return { ...write, id, json: "" };
    const json = toJson(write.data, where);
    // Read back once, so that what is returned is what was stored: JSON has no -0.
    return { ...write, id, json, data: JSON.parse(json) as DocumentData };
  });
}

export function checkId(id: unknown, where: string): void {
  if (typeof id !== "string" || !ID.test(id))
    throw new SiteError(
      "invalid",
      `${where}: "id" must be 1 to 128 characters out of A-Z, a-z, 0-9 and _ . : -`,
    );
}

async function readTouched(
  db: Sql,
  siteId: string,
  writes: CheckedWrite[],
): Promise<Map<string, Touched>> {
  const touched = new Map<string, Touched>(
    writes.map(({ collection, id }) => [
      keyOf({ collection, id }),
      { collection, id, before: null, after: null, writes: 0 },
    ]),
  );
  const reads = byCollection([...touched.values()]).flatMap(([collection, documents]) =>
    eachIds(
      documents.map(({ id }) => id),
      (list) =>
        join(
          `SELECT * FROM documents`,
          sql`WHERE site_id = ${siteId} AND collection = ${collection} AND id IN`,
          list,
        ),
    ),
  );
  for (const { rows } of await db.batch(reads))
    for (const row of rows as unknown as (DocumentRow & { collection: string })[]) {
      const document = touched.get(keyOf(row)) as Touched;
      document.before = row;
      document.after = { ...row, isNew: false };
    }
  return touched;
}

/** Checks one write against the rules and the document as earlier writes left it, and applies it. */
function applyWrite(
  ctx: DataContext,
  document: Touched,
  write: CheckedWrite,
  now: Date,
  prepare: (current: DocumentRow | null, isHidden: boolean) => Pick<DocumentRow, "data" | "value">,
): { document: Document; isNew: boolean } | null {
  const { collection, id } = write;
  document.writes++;
  const current = document.after;
  const rules = rulesOf(ctx, collection);
  if (write.op !== "delete" && !isDeclared(ctx, collection)) throw undeclared(collection);

  const rule =
    write.op === "delete"
      ? "delete"
      : write.op === "create" || (write.op === "upsert" && !current)
        ? "create"
        : "update";
  const authorId = rule === "create" ? null : (current?.author_id ?? null);
  const missing = () =>
    new SiteError(
      "not_found",
      `There is no document "${id}" in "${collection}", or you may not see it. Nothing was stored.`,
      { collection, id },
    );
  if (!canAccess(rules[rule], ctx, authorId)) {
    // Only `author` depends on the document, so only there would "forbidden" reveal that it exists.
    if (rules[rule] === "author" && !canAccess(rules.read, ctx, authorId)) throw missing();
    throw denied(rule, collection, rules[rule]);
  }

  // Who may write but not read learns nothing about what was there: not its rev, not its size.
  const canRead = canAccess(rules.read, ctx, current?.author_id ?? null);
  const currentRev = current && !current.isNew && canRead ? current.rev : undefined;
  const conflict = (message: string) =>
    new SiteError("conflict", `${message} Nothing was stored.`, { collection, id, currentRev });
  if (write.op === "create" && current)
    throw conflict(
      `"${collection}" already has a document "${id}". If an earlier try of yours created it, you are done; otherwise use update, or another id.`,
    );
  if (rule !== "create" && !current) throw missing();
  if ("rev" in write && write.rev !== undefined && (current?.isNew || write.rev !== current?.rev))
    throw conflict(
      `Document "${id}" in "${collection}" is no longer at rev ${write.rev}: someone changed it. Read it again, then repeat your change with the new rev.`,
    );

  if (write.op === "delete") {
    document.after = null;
    return null;
  }
  const by = attribute(ctx.actor, ctx.membership);
  const at = now.toISOString();
  const isTrusted = by.origin === "member" || by.origin === "agent";
  const keepsOutside = write.op === "update" && current?.outside === 1;
  // Whoever claimed an id first must not keep the author's rights over what an editor or a source
  // puts there.
  const takesOver = write.op !== "update" && isEditor(ctx);
  const after: NextRow = {
    id,
    rev: current ? current.rev + 1 : document.writes,
    isNew: current?.isNew ?? true,
    ...prepare(write.op === "update" ? current : null, !canRead),
    author_id: current && !takesOver ? current.author_id : by.id,
    attribution: JSON.stringify(by),
    outside: isTrusted && !keepsOutside ? 0 : 1,
    created_at: current?.created_at ?? at,
    updated_at: at,
  };
  document.after = after;
  const result = toDocument(after, by.id);
  return {
    // An update must not become a way to read the fields that were there already.
    document: canAccess(rules.read, ctx, after.author_id)
      ? result
      : { ...result, data: write.data },
    isNew: after.isNew,
  };
}

/** The first results are the new revisions of the collections, in the order of `groups`. */
async function saveTouched(
  db: Sql,
  siteId: string,
  groups: [string, Touched[]][],
): Promise<Statement[]> {
  const touched = groups.flatMap(([, documents]) => documents);
  const unchanged = chunks(touched, 30).map((some) =>
    guard(
      join(
        ...some.flatMap(({ collection, id, before }, index) => [
          index ? "AND" : "",
          before ? "EXISTS" : "NOT EXISTS",
          sql`(SELECT 1 FROM documents WHERE site_id = ${siteId} AND collection = ${collection} AND id = ${id}`,
          before ? `AND rev = ${before.rev})` : ")",
        ]),
      ),
    ),
  );
  const changes = await Promise.all(
    groups.map(async ([collection, documents]) => {
      const rows = documents.flatMap(({ after }) => after ?? []);
      const ids = documents.map(({ id }) => id);
      const created = rows.filter(({ isNew }) => isNew).map(({ id }) => id);
      return [
        ...removeDocuments(siteId, collection, ids),
        ...(await insertDocuments(siteId, collection, rows)),
        ...eachIds(created, (list) =>
          join(
            sql`UPDATE documents SET rev = rev - ${countWrites(documents)} +
              (SELECT revision FROM collections WHERE site_id = ${siteId} AND collection = ${collection})
              WHERE site_id = ${siteId} AND collection = ${collection} AND id IN`,
            list,
          ),
        ),
      ];
    }),
  );
  const added =
    touched.filter(({ after }) => after).length - touched.filter(({ before }) => before).length;
  if (added > 0) await checkRoom(db, siteId, added);
  return [
    // First, so that Postgres makes concurrent writers wait here instead of deadlocking later.
    ...groups.map(([collection, documents]) =>
      bumpRevision(siteId, collection, countWrites(documents)),
    ),
    ...unchanged,
    ...changes.flat(),
    ...(added > 0 ? [guard(isWithinLimit(siteId))] : []),
  ];
}

export const isWithinLimit = (siteId: string) =>
  sql`(SELECT COUNT(*) FROM documents WHERE site_id = ${siteId}) <= ${LIMITS.documentsPerSite}`;

async function checkRoom(db: Sql, siteId: string, added: number): Promise<void> {
  const stored = await first<{ n: number }>(
    db,
    sql`SELECT COUNT(*) AS n FROM documents WHERE site_id = ${siteId}`,
  );
  if ((stored?.n ?? 0) + added > LIMITS.documentsPerSite) throw siteFull();
}

export const siteFull = () =>
  new SiteError(
    "limit",
    `A site can hold ${LIMITS.documentsPerSite} documents and this would pass that. Nothing was stored. Delete documents that are no longer needed first.`,
    { limit: LIMITS.documentsPerSite },
  );

/** Sorted, so that all writers lock collections in the same order. */
function byCollection(touched: Touched[]): [string, Touched[]][] {
  const groups = new Map<string, Touched[]>();
  for (const document of touched)
    groups.set(document.collection, [...(groups.get(document.collection) ?? []), document]);
  return [...groups].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Works out what a write leaves, and checks it against the size limit and the collection's schema. */
function documentWriter(ctx: DataContext) {
  const work = new Work(WRITE_WORK);
  const validators = new Map<string, ReturnType<typeof schemaValidator>>();
  return (
    write: CheckedWrite,
    where: string,
    current: DocumentRow | null,
    isHidden: boolean,
  ): { data: string; value: Record<string, unknown> } => {
    const { collection, json } = write;
    const sent = write.op === "delete" ? {} : write.data;
    work.spend(JSON_COST * (json.length + (current?.data.length ?? 0)));
    const value = current ? { ...parsedData(current), ...sent } : sent;
    const data = current ? toText(value, where, isHidden) : json;

    const schema = ctx.manifest.collections[collection]?.schema;
    if (!schema) return { data, value };
    const validate = validators.get(collection) ?? schemaValidator(schema);
    validators.set(collection, validate);
    const problems = validate(value, work);
    if (problems.length)
      throw new SiteError(
        "invalid",
        `${where}: the document does not fit the schema of "${collection}". ${current && isHidden ? "" : problems.join(" ")}`.trim(),
        { collection },
      );
    return { data, value };
  };
}
