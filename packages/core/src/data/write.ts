import { LIMITS } from "@agent-sites/format";
import { type OutputUnit, Validator } from "@cfworker/json-schema";
import { attribute, requireScope } from "../actors.ts";
import type { DataContext, Document, Write } from "../contracts.ts";
import { first, GuardFailed, guard, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Sql, Statement } from "../ports.ts";
import { canAccess, denied, isDeclared, rulesOf, undeclared } from "./access.ts";
import {
  bumpRevision,
  chunks,
  type DocumentRow,
  eachIds,
  insertDocuments,
  join,
  removeDocuments,
  toDocument,
} from "./documents.ts";
import { ID, toJson } from "./fields.ts";

/** At least one of the writers racing for a document succeeds in each round, so this many can race. */
const ATTEMPTS = 20;

/** A document the batch touches: as it was read, and as the writes so far leave it. */
interface Touched {
  collection: string;
  id: string;
  before: DocumentRow | null;
  after: DocumentRow | null;
}

/**
 * Works the writes out in memory on a snapshot, then stores the outcome in one batch that fails if
 * any of those documents changed since. In that case it starts over from what is there now, so an
 * update without `rev` never undoes someone else's change to other fields.
 */
export async function writeDocuments(
  db: Sql,
  now: Date,
  ctx: DataContext,
  input: Write[],
): Promise<(Document | null)[]> {
  requireScope(ctx.actor, "write");
  const writes = checkWrites(input);
  if (writes.length === 0) return [];
  const validate = schemaValidator(ctx);

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const touched = await readTouched(db, ctx.siteId, writes);
    const results = writes.map((write, index) =>
      applyWrite(ctx, touched.get(keyOf(write)) as Touched, write, now, (data) =>
        validate(write.collection, data, `writes[${index}]`),
      ),
    );
    try {
      await db.batch(await saveTouched(db, ctx.siteId, [...touched.values()]));
      return results;
    } catch (error) {
      if (!(error instanceof GuardFailed)) throw error;
    }
  }
  throw new SiteError(
    "conflict",
    "Too many others are writing to the same documents right now. Nothing was stored. Try again.",
  );
}

const keyOf = (write: { collection: string; id: string }) => `${write.collection} ${write.id}`;

type IdentifiedWrite = Write & { id: string };

/** Everything that can be said without looking at the site or its database. */
function checkWrites(writes: Write[]): IdentifiedWrite[] {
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
    if (write.op !== "delete") toJson(write.data, where);
    return { ...write, id };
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
  writes: IdentifiedWrite[],
): Promise<Map<string, Touched>> {
  const touched = new Map<string, Touched>(
    writes.map(({ collection, id }) => [
      keyOf({ collection, id }),
      { collection, id, before: null, after: null },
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
      document.after = row;
    }
  return touched;
}

/** Checks one write against the rules and the document as earlier writes left it, and applies it. */
function applyWrite(
  ctx: DataContext,
  document: Touched,
  write: IdentifiedWrite,
  now: Date,
  validate: (data: Record<string, unknown>) => string,
): Document | null {
  const { collection, id } = write;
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

  const conflict = (message: string) =>
    new SiteError("conflict", `${message} Nothing was stored.`, {
      collection,
      id,
      currentRev: current?.rev ?? null,
    });
  if (write.op === "create" && current)
    throw conflict(
      `"${collection}" already has a document "${id}". If an earlier try of yours created it, you are done; otherwise use update, or another id.`,
    );
  if (rule !== "create" && !current) throw missing();
  if ("rev" in write && write.rev !== undefined && write.rev !== current?.rev)
    throw conflict(
      `Document "${id}" in "${collection}" is at rev ${current?.rev}, not ${write.rev}: someone changed it. Read it again, then repeat your change with the new rev.`,
    );

  if (write.op === "delete") {
    document.after = null;
    return null;
  }
  const by = attribute(ctx.actor, ctx.role);
  const at = now.toISOString();
  const isTrusted = by.origin === "member" || by.origin === "agent";
  const keepsOutside = write.op === "update" && current?.outside === 1;
  const after: DocumentRow = {
    id,
    rev: (current?.rev ?? 0) + 1,
    data: validate(
      write.op === "update" && current
        ? { ...JSON.parse(current.data), ...write.data }
        : write.data,
    ),
    author_id: current?.author_id ?? by.id,
    attribution: JSON.stringify(by),
    outside: isTrusted && !keepsOutside ? 0 : 1,
    created_at: current?.created_at ?? at,
    updated_at: at,
  };
  document.after = after;
  const result = toDocument(after, by.id);
  // An update must not become a way to read the fields that were there already.
  return canAccess(rules.read, ctx, after.author_id) ? result : { ...result, data: write.data };
}

async function saveTouched(db: Sql, siteId: string, touched: Touched[]): Promise<Statement[]> {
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
    byCollection(touched).map(async ([collection, documents]) => [
      // First, so that Postgres makes concurrent writers wait here instead of deadlocking later.
      bumpRevision(siteId, collection),
      ...removeDocuments(
        siteId,
        collection,
        documents.map(({ id }) => id),
      ),
      ...(await insertDocuments(
        siteId,
        collection,
        documents.flatMap(({ after }) => after ?? []),
      )),
    ]),
  );
  const added =
    touched.filter(({ after }) => after).length - touched.filter(({ before }) => before).length;
  if (added > 0) await checkRoom(db, siteId, added);
  return [...unchanged, ...changes.flat(), ...(added > 0 ? [guard(isWithinLimit(siteId))] : [])];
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

/** Checks data against the collection's schema and the size limits. Returns it as JSON text. */
function schemaValidator(ctx: DataContext) {
  const validators = new Map<string, Validator>();
  return (collection: string, data: Record<string, unknown>, where: string): string => {
    const json = toJson(data, where);
    const schema = ctx.manifest.collections[collection]?.schema;
    if (!schema) return json;
    let errors: OutputUnit[];
    try {
      const validator = validators.get(collection) ?? new Validator(schema, "2020-12", false);
      validators.set(collection, validator);
      const result = validator.validate(data);
      if (result.valid) return json;
      errors = result.errors;
    } catch (error) {
      throw new SiteError(
        "invalid",
        `The "schema" of collection "${collection}" in site.json cannot be used: ${(error as Error).message}. Correct it there.`,
        { collection },
      );
    }
    throw new SiteError(
      "invalid",
      `${where}: the document does not fit the schema of "${collection}". ${problems(errors)}`,
      { collection },
    );
  };
}

/** The innermost errors: "a property does not match" says nothing the property's own error does not. */
function problems(all: OutputUnit[]): string {
  const errors = all.slice(0, 100);
  const lines = errors
    .filter(
      ({ instanceLocation }) =>
        !errors.some((other) => other.instanceLocation.startsWith(`${instanceLocation}/`)),
    )
    .map(({ instanceLocation, error }) => `${instanceLocation.slice(1) || "/"}: ${error}`);
  return [...new Set(lines)].slice(0, 5).join(" ").slice(0, 1_000);
}
