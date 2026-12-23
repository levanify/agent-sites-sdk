/**
 * Data the host fetches for a site. A run is claimed with a lease in the `sources` table: whoever
 * sets `lease_until` runs it, and if that server dies the lease ends and another one takes over.
 */
import type { Manifest, Source } from "@agent-sites/format";
import { requireScope } from "../actors.ts";
import type { SiteWithRole, SourceStatus, SourcesService } from "../contracts.ts";
import { all, first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import type { Statement } from "../ports.ts";
import { consoleUrl } from "../sites/access.ts";
import { fetchJson } from "./fetch.ts";
import { mapRows, mapSnapshot } from "./map.ts";
import { nextRun } from "./schedule.ts";
import { createSecrets } from "./secrets.ts";
import { store } from "./store.ts";

export { scheduleProblem } from "./schedule.ts";

const LEASE_MS = 5 * 60_000;
const MANUAL_INTERVAL_MS = 10_000;
const DAY_MS = 24 * 60 * 60_000;
const RUNS_PER_TICK = 20;
const CONCURRENT_RUNS = 4;

interface SourceRow {
  site_id: string;
  name: string;
  next_run_at: string | null;
  lease_until: string | null;
  last_run_at: string | null;
  state: SourceStatus["state"];
  message: string;
}

type Outcome = Pick<SourceStatus, "state" | "message">;

/** A row as it was when this server claimed it. */
interface Claim {
  row: SourceRow;
  leaseUntil: Date;
  manual: boolean;
}

export function createSources(context: Context): SourcesService {
  const { ports, config, services } = context;
  const { control } = ports;
  const { resolve, ...secretMethods } = createSecrets(context);

  const readRow = (siteId: string, name: string) =>
    first<SourceRow>(
      control,
      sql`SELECT * FROM sources WHERE site_id = ${siteId} AND name = ${name}`,
    );

  const manifestOf = async (site: SiteWithRole): Promise<Manifest | null> => {
    const version = site.liveVersion ?? site.draftVersion;
    return version ? (await services.sites.version(site.id, version)).manifest : null;
  };

  /** Take the lease if nobody holds it and `condition` still holds. */
  async function claim(
    siteId: string,
    name: string,
    condition: Statement,
    manual: boolean,
  ): Promise<Claim | null> {
    const now = ports.now();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    const [update, read] = await control.batch([
      {
        sql: `UPDATE sources SET lease_until = ? WHERE site_id = ? AND name = ?
              AND (lease_until IS NULL OR lease_until <= ?) AND (${condition.sql})`,
        params: [
          leaseUntil.toISOString(),
          siteId,
          name,
          now.toISOString(),
          ...(condition.params ?? []),
        ],
      },
      sql`SELECT * FROM sources WHERE site_id = ${siteId} AND name = ${name}`,
    ]);
    if (!update?.changes) return null;
    return { row: read?.rows[0] as unknown as SourceRow, leaseUntil, manual };
  }

  /** Fetch and store. Never throws: every failure becomes the source's state and message. */
  async function run(manifest: Manifest, source: Source, claimed: Claim): Promise<Outcome> {
    const { site_id: siteId, name } = claimed.row;
    let secrets: string[] = [];
    let outcome: Outcome;
    try {
      const resolved = await resolve(siteId, source);
      secrets = resolved.values;
      if (resolved.missing.length)
        return {
          state: "waiting",
          message: `Waiting for ${resolved.missing.map((secret) => `the secret "${secret}"`).join(" and ")}. The site's owner can enter it for ${new URL(source.url).hostname} at ${consoleUrl(config, siteId)}`,
        };
      const response = await fetchJson(ports.outbound, config, {
        url: source.url,
        headers: resolved.headers,
      });
      const text = secrets.length ? JSON.stringify(response) : "";
      if (secrets.some((secret) => text.includes(JSON.stringify(secret).slice(1, -1))))
        throw new SiteError(
          "upstream",
          "The response contains the secret that was sent, so it was not stored. Use a URL that does not repeat request headers.",
        );
      outcome = {
        state: "ok",
        message: await storeResponse(manifest, source, claimed, response),
      };
    } catch (error) {
      if (!(error instanceof SiteError))
        // Only the name: the message of a database error can quote document contents.
        console.error(`Source ${name} of ${siteId} failed: ${(error as Error).name}`);
      outcome = {
        state: "failed",
        message:
          error instanceof SiteError
            ? error.message
            : "The refresh failed because of a problem on this server. Try again later.",
      };
    }
    const lower = outcome.message.toLowerCase();
    if (secrets.some((secret) => lower.includes(secret.toLowerCase())))
      outcome.message = "The details are left out because they contain a secret.";
    return outcome;
  }

  async function storeResponse(
    manifest: Manifest,
    source: Source,
    { row, leaseUntil }: Claim,
    response: unknown,
  ): Promise<string> {
    const target = { siteId: row.site_id, name: row.name, manifest, source, leaseUntil };
    if (source.mode === "snapshot") {
      const documents = mapSnapshot(response, ports.now());
      const { changed } = await store(context, { ...target, documents });
      return changed ? "Fetched and stored." : "Fetched. Nothing changed.";
    }
    const { documents, skipped } = await mapRows(source, response);
    const { changed, deleted } = await store(context, { ...target, documents });
    const parts = [
      `Fetched ${documents.size} rows: ${changed} new or changed, ${deleted} deleted.`,
    ];
    if (skipped)
      parts.push(
        `Skipped ${skipped} that are not objects, have no text or number at "${source.key}", or repeat an earlier key.`,
      );
    return parts.join(" ");
  }

  /** Release the lease and plan the next run, unless another server took over meanwhile. */
  async function finish(claimed: Claim, source: Source, outcome: Outcome): Promise<void> {
    const { row, leaseUntil } = claimed;
    const now = ports.now();
    const next = nextAfter(claimed, source, outcome, now)?.toISOString() ?? null;
    await control.batch([
      // `next_run_at` stays when it was changed during the run, by a publish or a new secret.
      sql`UPDATE sources SET lease_until = NULL, last_run_at = ${now.toISOString()},
            state = ${outcome.state}, message = ${outcome.message},
            next_run_at = CASE WHEN next_run_at = ${row.next_run_at} THEN ${next} ELSE next_run_at END
          WHERE site_id = ${row.site_id} AND name = ${row.name}
            AND lease_until = ${leaseUntil.toISOString()}`,
    ]);
  }

  async function runScheduled(siteId: string, name: string): Promise<boolean> {
    const now = ports.now().toISOString();
    const claimed = await claim(siteId, name, sql`next_run_at <= ${now}`, false);
    if (!claimed) return false;
    const site = await services.sites.get({ kind: "system", reason: "schedule" }, siteId);
    const manifest = await manifestOf(site);
    const source = manifest && sourceNamed(manifest, name);
    if (!manifest || !source) {
      await control.batch([sql`DELETE FROM sources WHERE site_id = ${siteId} AND name = ${name}`]);
      return false;
    }
    await finish(claimed, source, await run(manifest, source, claimed));
    return true;
  }

  return {
    ...secretMethods,

    async sync(siteId, manifest) {
      const now = ports.now();
      const at = now.toISOString();
      const names = Object.keys(manifest.sources);
      await control.batch([
        {
          sql: `DELETE FROM sources WHERE site_id = ?${names.length ? ` AND name NOT IN (${names.map(() => "?").join(", ")})` : ""}`,
          params: [siteId, ...names],
        },
        ...Object.entries(manifest.sources).map(([name, source]) => {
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
      ]);
    },

    async refresh(actor, siteId, name) {
      requireScope(actor, "write");
      const site = await services.sites.get(actor, siteId, "editor");
      const manifest = await manifestOf(site);
      const source = manifest && sourceNamed(manifest, name);
      if (!manifest || !source)
        throw new SiteError(
          "not_found",
          `The ${site.liveVersion ? "published" : "draft"} site.json has no source "${name}".${site.liveVersion ? " Publish the version that adds it first." : ""}`,
        );

      await control.batch([
        sql`INSERT INTO sources (site_id, name, state, message)
            VALUES (${site.id}, ${name}, 'never_run', '') ON CONFLICT (site_id, name) DO NOTHING`,
      ]);
      const before = new Date(ports.now().getTime() - MANUAL_INTERVAL_MS).toISOString();
      // A waiting source sent nothing, so it can be tried as soon as the secret is there.
      const claimed = await claim(
        site.id,
        name,
        sql`last_run_at IS NULL OR last_run_at <= ${before} OR state = 'waiting'`,
        true,
      );
      if (!claimed)
        throw new SiteError(
          "limit",
          `"${name}" is being refreshed or was refreshed a moment ago. Wait ${MANUAL_INTERVAL_MS / 1000} seconds, then look at its status.`,
        );
      const outcome = await run(manifest, source, claimed);
      await finish(claimed, source, outcome);
      await services.sites.record(site.id, actor, "source.refreshed", {
        source: name,
        state: outcome.state,
      });
      return toStatus(name, source, await readRow(site.id, name));
    },

    async status(actor, siteId) {
      const site = await services.sites.get(actor, siteId);
      const manifest = await manifestOf(site);
      const rows = await all<SourceRow>(
        control,
        sql`SELECT * FROM sources WHERE site_id = ${site.id}`,
      );
      return Object.entries(manifest?.sources ?? {}).map(([name, source]) =>
        toStatus(name, source, rows.find((row) => row.name === name) ?? null),
      );
    },

    async runDue() {
      const now = ports.now().toISOString();
      const due = await all<{ site_id: string; name: string }>(
        control,
        sql`SELECT sources.site_id, sources.name FROM sources JOIN sites ON sites.id = sources.site_id
            WHERE sources.next_run_at <= ${now}
              AND (sources.lease_until IS NULL OR sources.lease_until <= ${now})
              AND sites.trashed_at IS NULL AND sites.live_version IS NOT NULL
            ORDER BY sources.next_run_at LIMIT ${RUNS_PER_TICK}`,
      );
      let ran = 0;
      const worker = async () => {
        for (let next = due.shift(); next; next = due.shift())
          try {
            if (await runScheduled(next.site_id, next.name)) ran++;
          } catch (error) {
            // The lease ends by itself, and then the source is tried again.
            console.error(
              `Source ${next.name} of ${next.site_id} was not run: ${(error as Error).name}`,
            );
          }
      };
      await Promise.all(Array.from({ length: CONCURRENT_RUNS }, worker));
      return ran;
    },
  };
}

// Object.hasOwn, because the name comes from the caller and could be "constructor".
const sourceNamed = (manifest: Manifest, name: string) =>
  Object.hasOwn(manifest.sources, name) ? manifest.sources[name] : undefined;

/**
 * The next time on the schedule. A scheduled run that fails again waits twice as long as it did
 * last time, up to a day. Counted from now, so runs missed while a server was down are not made up.
 */
function nextAfter(claimed: Claim, source: Source, { state }: Outcome, now: Date): Date | null {
  const { row, manual } = claimed;
  const scheduled = nextRun(source, now);
  const planned = row.next_run_at && new Date(row.next_run_at);
  if (!scheduled || !planned || state !== "failed") return scheduled;
  if (manual) return planned;
  if (row.state !== "failed" || !row.last_run_at) return scheduled;
  const waited = planned.getTime() - new Date(row.last_run_at).getTime();
  const later = new Date(now.getTime() + Math.min(2 * waited, DAY_MS));
  return later > scheduled ? later : scheduled;
}

function toStatus(name: string, source: Source, row: SourceRow | null): SourceStatus {
  return {
    name,
    schedule: source.schedule ?? null,
    nextRunAt: row?.next_run_at ?? null,
    lastRunAt: row?.last_run_at ?? null,
    state: row?.state ?? "never_run",
    message: row?.message || "Not fetched yet.",
  };
}
