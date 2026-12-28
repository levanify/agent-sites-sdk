/**
 * A copy of each site's documents a day, kept beside the site's files. Versions cover files only, so this
 * is what brings data back after a mistake. It also brings it back after a disaster on hosts whose
 * document databases cannot be backed up from outside: then the files and the control database are enough.
 */
import { attribute, requirePerson } from "../actors.ts";
import type {
  Attribution,
  DataContext,
  ImportParts,
  KeptDocument,
  Snapshot,
  SnapshotsService,
} from "../contracts.ts";
import { type DocumentRow, parsedData } from "../data/documents.ts";
import { STAGING } from "../data/import.ts";
import { all, first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { Ports } from "../ports.ts";
import { consoleUrl, open } from "../sites/access.ts";
import { logged } from "../sites/activity.ts";
import { blobKey } from "../sites/versions.ts";

const DAY = 24 * 60 * 60_000;
const KEPT_DAYS = 14;
const SITES_PER_TICK = 5;
const ROWS_AT_ONCE = 50;
/** Unpacked. One part is in memory at a time. */
const PART_CHARS = 4 * 1024 * 1024;

interface SnapshotRow {
  site_id: string;
  id: string;
  at: string;
  /** JSON of each collection's revision, which tells whether anything has changed since. */
  revisions: string;
  parts: number;
  documents: number;
}

const partKeys = ({ site_id, id, parts }: SnapshotRow) =>
  Array.from({ length: parts }, (_, index) => blobKey(site_id, `${id}.${index + 1}`));

/** For when the site is deleted for good. */
export async function purgeSnapshots({ control, blobs }: Ports, siteId: string): Promise<void> {
  const rows = await all<SnapshotRow>(
    control,
    sql`SELECT * FROM snapshots WHERE site_id = ${siteId}`,
  );
  for (const row of rows) await blobs.delete(partKeys(row));
  await control.batch([sql`DELETE FROM snapshots WHERE site_id = ${siteId}`]);
}

export function createSnapshots(context: Context): SnapshotsService {
  const { ports, config, services } = context;
  const { control, blobs } = ports;

  const listRows = (siteId: string) =>
    all<SnapshotRow>(
      control,
      sql`SELECT * FROM snapshots WHERE site_id = ${siteId} ORDER BY at DESC, id DESC`,
    );

  const revisionsOf = (siteId: string) =>
    all<{ collection: string; revision: number }>(
      ports.siteData(siteId),
      sql`SELECT collection, revision FROM collections WHERE site_id = ${siteId} ORDER BY collection`,
    );

  /** Every document of the site, a line each, in parts. */
  async function* linesOf(siteId: string): AsyncGenerator<{ text: string; documents: number }> {
    let text = "";
    let documents = 0;
    for (let after = ["", ""]; ; ) {
      const rows = await all<DocumentRow & { collection: string }>(
        ports.siteData(siteId),
        sql`SELECT * FROM documents WHERE site_id = ${siteId}
            AND (collection > ${after[0] as string}
              OR (collection = ${after[0] as string} AND id > ${after[1] as string}))
            ORDER BY collection, id LIMIT ${ROWS_AT_ONCE}`,
      );
      for (const row of rows) {
        if (row.collection.includes(STAGING)) continue;
        if (text.length > PART_CHARS) {
          yield { text, documents };
          text = "";
          documents = 0;
        }
        const by = JSON.parse(row.attribution) as Attribution;
        const document: KeptDocument = {
          ...{ id: row.id, data: parsedData(row), origin: by.origin },
          kept: { authorId: row.author_id, by },
          ...{ createdAt: row.created_at, updatedAt: row.updated_at, outside: row.outside === 1 },
        };
        text += `${JSON.stringify([row.collection, document])}\n`;
        documents++;
      }
      const last = rows.at(-1);
      if (!last || rows.length < ROWS_AT_ONCE) break;
      after = [last.collection, last.id];
    }
    if (documents) yield { text, documents };
  }

  /** Nothing when the newest snapshot has the same. */
  async function take(siteId: string): Promise<void> {
    const revisions = JSON.stringify(await revisionsOf(siteId));
    const newest = (await listRows(siteId))[0];
    if (revisions === (newest?.revisions ?? "[]")) return;
    const row = {
      ...{ site_id: siteId, id: newId("snapshot"), at: ports.now().toISOString() },
      ...{ revisions, parts: 0, documents: 0 },
    };
    try {
      for await (const { text, documents } of linesOf(siteId)) {
        row.parts++;
        row.documents += documents;
        await blobs.put(partKeys(row).at(-1) as string, await gzip(text));
      }
      await control.batch([
        sql`INSERT INTO snapshots (site_id, id, at, revisions, parts, documents) VALUES
            (${siteId}, ${row.id}, ${row.at}, ${row.revisions}, ${row.parts}, ${row.documents})`,
      ]);
    } catch (error) {
      await blobs.delete(partKeys(row)).catch(() => {});
      throw error;
    }
  }

  /** Keeps the newest one from before the limit, which is how the data was on that day. */
  async function dropOld(siteId: string): Promise<void> {
    const limit = new Date(ports.now().getTime() - KEPT_DAYS * DAY).toISOString();
    for (const row of (await listRows(siteId)).filter(({ at }) => at < limit).slice(1)) {
      await blobs.delete(partKeys(row));
      await control.batch([
        sql`DELETE FROM snapshots WHERE site_id = ${siteId} AND id = ${row.id}`,
      ]);
    }
  }

  async function* partsOf(row: SnapshotRow): ImportParts {
    // Also what has appeared since, which goes.
    for (const { collection } of await revisionsOf(row.site_id))
      yield { collection, documents: [] };
    for (const key of partKeys(row)) {
      const bytes = await blobs.get(key);
      if (!bytes)
        throw new SiteError("upstream", "A file of this copy is missing. Choose another copy.");
      // Lines of one collection follow each other.
      let part: { collection: string; documents: KeptDocument[] } | undefined;
      for (const line of (await gunzip(bytes)).split("\n").filter(Boolean)) {
        const [collection, document] = JSON.parse(line) as [string, KeptDocument];
        if (part?.collection !== collection) {
          if (part) yield part;
          part = { collection, documents: [] };
        }
        part.documents.push(document);
      }
      if (part) yield part;
    }
  }

  async function putBack(row: SnapshotRow): Promise<void> {
    const site = await services.sites.get({ kind: "system", reason: "schedule" }, row.site_id);
    const { manifest } = await services.sites.unchecked.version(site.id, site.draftVersion);
    const ctx: DataContext = {
      ...{ siteId: site.id, manifest, membership: null },
      actor: { kind: "system", reason: "import" },
    };
    await services.data.importAll(ctx, partsOf(row));
  }

  async function visit(siteId: string): Promise<void> {
    const newest = (await listRows(siteId))[0];
    // Every write leaves a revision, for good. Without any, the documents were lost, not deleted.
    if (newest?.documents && !(await revisionsOf(siteId)).length) return putBack(newest);
    await take(siteId);
    await dropOld(siteId);
  }

  return {
    async list(actor, siteId) {
      const site = await open(context, actor, siteId, "editor");
      return (await listRows(site.id)).map(
        ({ id, at, documents }): Snapshot => ({ id, at, documents }),
      );
    },

    async restore(actor, siteId, id) {
      requirePerson(actor, "bring back earlier data", consoleUrl(config, siteId));
      const site = await open(context, actor, siteId, "owner");
      const row = await first<SnapshotRow>(
        control,
        sql`SELECT * FROM snapshots WHERE site_id = ${site.id} AND id = ${id}`,
      );
      if (!row)
        throw new SiteError(
          "not_found",
          "This copy is no longer kept. Reload the page to see which are.",
        );
      // So that this can be undone too.
      await take(site.id);
      await putBack(row);
      const at = ports.now().toISOString();
      await control.batch([
        logged(site.id, at, attribute(actor, site.role), "data.restored", { from: row.at }),
      ]);
    },

    async takeDue() {
      const now = ports.now();
      const tomorrow = new Date(now.getTime() + DAY).toISOString();
      const due = sql`trashed_at IS NULL AND draft_version > 0
        AND (snapshot_at IS NULL OR snapshot_at <= ${now.toISOString()})`;
      const sites = await all<{ id: string }>(control, {
        sql: `SELECT id FROM sites WHERE ${due.sql} ORDER BY COALESCE(snapshot_at, '') LIMIT ${SITES_PER_TICK}`,
        params: due.params,
      });
      let visited = 0;
      for (const { id } of sites)
        try {
          // First, so that one that cannot be done does not hold up the others.
          const [claim] = await control.batch([
            {
              sql: `UPDATE sites SET snapshot_at = ? WHERE id = ? AND ${due.sql}`,
              params: [tomorrow, id, ...(due.params ?? [])],
            },
          ]);
          if (!claim?.changes) continue;
          await visit(id);
          visited++;
        } catch (error) {
          console.error(`The data of ${id} was not copied: ${(error as Error).name}`);
        }
      return visited;
    },
  };
}

const through = async (bytes: BodyInit, transform: CompressionStream | DecompressionStream) =>
  new Response(
    (new Response(bytes).body as ReadableStream<Uint8Array>).pipeThrough(
      transform as ReadableWritablePair<Uint8Array, Uint8Array>,
    ),
  );
const gzip = async (text: string) =>
  new Uint8Array(await (await through(text, new CompressionStream("gzip"))).arrayBuffer());
const gunzip = async (bytes: Uint8Array) =>
  (await through(bytes as BodyInit, new DecompressionStream("gzip"))).text();
