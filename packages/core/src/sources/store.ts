import { LIMITS, type Manifest, type Source } from "@agent-sites/format";
import { Effect } from "effect";
import { attribute } from "../actors.ts";
import type { DataContext, DataService, DocumentData, SystemActor, Write } from "../contracts.ts";
import { all, chunks, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import type { Sql, Statement } from "../ports.ts";
import { storedData } from "../stored.ts";
import { now } from "../time.ts";
import { nextRun } from "./schedule.ts";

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
      return typeof before !== "string" || content(storedData(before)) !== content(data);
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

/**
 * Makes the site's rows match the sources of the version that goes live. For the same batch that
 * makes it live: published apart, a crash or a second publish could leave one version's page with
 * another's sources.
 */
export function publishSources(siteId: string, { sources }: Manifest, now: Date): Statement[] {
  const at = now.toISOString();
  const names = Object.keys(sources);
  return [
    {
      sql: `DELETE FROM sources WHERE site_id = ?${names.length ? ` AND name NOT IN (${names.map(() => "?").join(", ")})` : ""}`,
      params: [siteId, ...names],
    },
    ...Object.entries(sources).map(([name, source]) => {
      const next = nextRun(source, now)?.toISOString() ?? null;
      if (!next)
        return sql`INSERT INTO sources (site_id, name, state, message)
          VALUES (${siteId}, ${name}, 'never_run', '')
          ON CONFLICT (site_id, name) DO UPDATE SET next_run_at = NULL`;
      // Newly scheduled: now. Overdue: stays due. Otherwise the next time on the schedule, which
      // is the time already there unless the schedule changed or failures had delayed it.
      return sql`INSERT INTO sources (site_id, name, next_run_at, state, message)
        VALUES (${siteId}, ${name}, ${at}, 'never_run', '')
        ON CONFLICT (site_id, name) DO UPDATE SET next_run_at = CASE
          WHEN sources.next_run_at IS NULL THEN excluded.next_run_at
          WHEN sources.next_run_at <= ${at}
            AND (sources.lease_until IS NULL OR sources.lease_until <= ${at})
            THEN sources.next_run_at
          ELSE ${next} END`;
    }),
  ];
}
