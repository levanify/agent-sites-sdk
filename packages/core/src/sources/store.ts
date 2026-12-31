import { LIMITS, type Source } from "@agent-sites/format";
import { Effect } from "effect";
import { attribute } from "../actors.ts";
import type { DataContext, DataService, DocumentData, SystemActor, Write } from "../contracts.ts";
import { all, chunks, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import type { Sql } from "../ports.ts";
import { now } from "../time.ts";

/**
 * Make the collection hold `documents`, writing only what differs so that pages do not see changes
 * that are none. Documents this source created earlier and did not return now are deleted when it prunes.
 */
export const store = Effect.fnUntraced(function* (
  /** The site's own database, and the service that writes to it. */
  db: Sql,
  data: DataService,
  input: Pick<DataContext, "siteId" | "manifest"> & {
    name: string;
    source: Source;
    documents: Map<string, Record<string, unknown>>;
    /** When another server may take over this source. */
    leaseUntil: Date;
  },
) {
  const { siteId, manifest, name, source, documents } = input;
  const actor: SystemActor = { kind: "system", reason: "source", source: name };
  const author = attribute(actor, null).id;
  const collection = source.into;
  const ids = [...documents.keys()];

  // Read with SQL because the data service can neither look up many ids nor filter by author.
  const found = yield* run(
    db,
    chunks(ids, 90).map((some) => ({
      sql: `SELECT id, data, author_id FROM documents WHERE site_id = ? AND collection = ?
            AND id IN (${some.map(() => "?").join(", ")})`,
      params: [siteId, collection, ...some],
    })),
  );
  // What someone else created is written even when it is the same, which makes it this source's own.
  const stored = new Map(
    found
      .flatMap(({ rows }) => rows)
      .filter((row) => row.author_id === author)
      .map((row) => [row.id, row.data]),
  );
  const prune = source.mode === "rows" && source.prune;
  const own = prune
    ? yield* all<{ id: string }>(
        db,
        sql`SELECT id FROM documents WHERE site_id = ${siteId} AND collection = ${collection}
            AND author_id = ${author}`,
      )
    : [];

  // The fetch time of a snapshot is not news.
  const content = (data: DocumentData) =>
    canonicalJson(source.mode === "snapshot" ? data.value : data);
  const upserts: Write[] = [...documents]
    .filter(([id, data]) => {
      const before = stored.get(id);
      return (
        typeof before !== "string" || content(JSON.parse(before) as DocumentData) !== content(data)
      );
    })
    .map(([id, data]) => ({ op: "upsert", collection, id, data }));
  const deletes: Write[] = own
    .filter(({ id }) => !documents.has(id))
    .map(({ id }) => ({ op: "delete", collection, id }));

  const context: DataContext = {
    siteId,
    manifest,
    actor,
    membership: "editor",
  };
  for (const writes of chunks([...upserts, ...deletes], LIMITS.writesPerBatch)) {
    if ((yield* now) >= input.leaseUntil)
      return yield* refuse("upstream", "Storing the result took too long and was stopped.");
    yield* data.write(context, writes);
  }
  return { changed: upserts.length, deleted: deletes.length };
});

/** Objects that differ only in the order of their keys give the same text. */
const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_, item) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
