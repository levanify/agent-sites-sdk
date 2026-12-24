import { LIMITS, type Source } from "@agent-sites/format";
import type { DataContext, Write } from "../contracts.ts";
import { all, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";

/**
 * Make the collection hold `documents`, writing only what differs so that pages do not see changes
 * that are none. Documents this source created earlier and did not return now are deleted when it prunes.
 */
export async function store(
  { ports, services }: Context,
  input: Pick<DataContext, "siteId" | "manifest"> & {
    name: string;
    source: Source;
    documents: Map<string, Record<string, unknown>>;
    /** When another server may take over this source. */
    leaseUntil: Date;
  },
): Promise<{ changed: number; deleted: number }> {
  const { siteId, manifest, name, source, documents } = input;
  const collection = source.into;
  const ids = [...documents.keys()];

  // Read with SQL because the data service can neither look up many ids nor filter by author.
  const db = ports.siteData(siteId);
  const found = await db.batch(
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
      .filter((row) => row.author_id === `source:${name}`)
      .map((row) => [row.id, row.data]),
  );
  const prune = source.mode === "rows" && source.prune;
  const own = prune
    ? await all<{ id: string }>(
        db,
        sql`SELECT id FROM documents WHERE site_id = ${siteId} AND collection = ${collection}
            AND author_id = ${`source:${name}`}`,
      )
    : [];

  // The fetch time of a snapshot is not news.
  const content = (data: Record<string, unknown>) =>
    canonicalJson(source.mode === "snapshot" ? data.value : data);
  const upserts: Write[] = [...documents]
    .filter(([id, data]) => {
      const before = stored.get(id);
      return typeof before !== "string" || content(JSON.parse(before)) !== content(data);
    })
    .map(([id, data]) => ({ op: "upsert", collection, id, data }));
  const deletes: Write[] = own
    .filter(({ id }) => !documents.has(id))
    .map(({ id }) => ({ op: "delete", collection, id }));

  const context: DataContext = {
    siteId,
    manifest,
    actor: { kind: "system", reason: "source", source: name },
    membership: "editor",
  };
  for (const writes of chunks([...upserts, ...deletes], LIMITS.writesPerBatch)) {
    if (ports.now() >= input.leaseUntil)
      throw new SiteError("upstream", "Storing the result took too long and was stopped.");
    await services.data.write(context, writes);
  }
  return { changed: upserts.length, deleted: deletes.length };
}

/** Objects that differ only in the order of their keys give the same text. */
const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_, item) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}
