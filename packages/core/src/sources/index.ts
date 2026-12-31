/**
 * Data the host fetches for a site. A run is claimed with a lease in the `sources` table: whoever
 * sets `lease_until` runs it, and if that server dies the lease ends and another one takes over.
 */
import type { Manifest, Source } from "@agent-sites/format";
import { Effect, Exit, Layer, Option } from "effect";
import { requireScope } from "../actors.ts";
import {
  Data,
  Sites,
  type SiteWithRole,
  type SourceStatus,
  Sources,
  type SourcesService,
} from "../contracts.ts";
import { all, first, run, sql } from "../db/sql.ts";
import { refuse, type SiteError } from "../errors.ts";
import { contained, logDefect } from "../log.ts";
import { Control, consoleUrl, Outbound, Settings, SiteData, type Statement } from "../ports.ts";

import { dateOf, later, latest, now, nowText } from "../time.ts";
import { containsSecret } from "./echo.ts";
import { fetchJson } from "./fetch.ts";
import { mapRows, mapSnapshot } from "./map.ts";
import { nextRun } from "./schedule.ts";
import { makeSecrets } from "./secrets.ts";
import { store } from "./store.ts";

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

/** What the status of the source says. A refusal says why itself, and anything else is logged. */
const outcomeOf = (what: string, exit: Exit.Exit<Outcome, SiteError>): Effect.Effect<Outcome> => {
  if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
  const known = Exit.findErrorOption(exit);
  if (Option.isSome(known))
    return Effect.succeed({ state: "failed", message: known.value.message });
  return Effect.as(logDefect(what, exit.cause), {
    state: "failed",
    message: "The refresh failed because of a problem on this server. Try again later.",
  });
};

/** A row as it was when this server claimed it. */
interface Claim {
  row: SourceRow;
  leaseUntil: Date;
  manual: boolean;
}

const make = Effect.gen(function* () {
  const control = yield* Control;
  const siteData = yield* SiteData;
  const outbound = yield* Outbound;
  const config = yield* Settings;
  const sites = yield* Sites;
  const data = yield* Data;
  const secrets = yield* makeSecrets;

  const readRow = (siteId: string, name: string) =>
    first<SourceRow>(
      control,
      sql`SELECT * FROM sources WHERE site_id = ${siteId} AND name = ${name}`,
    );

  const manifestOf = Effect.fnUntraced(function* (site: SiteWithRole) {
    const version = site.liveVersion ?? site.draftVersion;
    return version ? (yield* sites.unchecked.version(site.id, version)).manifest : null;
  });

  /** Take the lease if nobody holds it and `condition` still holds. */
  const claim = Effect.fnUntraced(function* (
    siteId: string,
    name: string,
    condition: Statement,
    manual: boolean,
  ): Effect.fn.Return<Claim | null> {
    const at = yield* now;
    const leaseUntil = later(at, LEASE_MS);
    const [update, read] = yield* run(control, [
      {
        sql: `UPDATE sources SET lease_until = ? WHERE site_id = ? AND name = ?
              AND (lease_until IS NULL OR lease_until <= ?) AND (${condition.sql})`,
        params: [
          leaseUntil.toISOString(),
          siteId,
          name,
          at.toISOString(),
          ...(condition.params ?? []),
        ],
      },
      sql`SELECT * FROM sources WHERE site_id = ${siteId} AND name = ${name}`,
    ]);
    if (!update?.changes) return null;
    return { row: read?.rows[0] as unknown as SourceRow, leaseUntil, manual };
  });

  const storeResponse = Effect.fnUntraced(function* (
    manifest: Manifest,
    source: Source,
    { row, leaseUntil }: Claim,
    response: unknown,
  ) {
    const target = { siteId: row.site_id, name: row.name, manifest, source, leaseUntil };
    const db = siteData.of(row.site_id);
    if (source.mode === "snapshot") {
      const documents = yield* Effect.fromResult(mapSnapshot(response, yield* now));
      const { changed } = yield* store(db, data, { ...target, documents });
      return changed ? "Fetched and stored." : "Fetched. Nothing changed.";
    }
    const { documents, skipped } = yield* mapRows(source, response);
    const { changed, deleted } = yield* store(db, data, { ...target, documents });
    const parts = [
      `Fetched ${documents.size} rows: ${changed} new or changed, ${deleted} deleted.`,
    ];
    if (skipped)
      parts.push(
        `Skipped ${skipped} that are not objects, have no text or number at "${source.key}", or repeat an earlier key.`,
      );
    return parts.join(" ");
  });

  /** Fetch and store. Never fails: every failure becomes the source's state and message. */
  const refresh = Effect.fnUntraced(function* (
    manifest: Manifest,
    source: Source,
    claimed: Claim,
  ): Effect.fn.Return<Outcome> {
    const { site_id: siteId, name } = claimed.row;
    let sent: string[] = [];
    const attempt = Effect.gen(function* (): Effect.fn.Return<Outcome, SiteError> {
      const resolved = yield* secrets.resolve(siteId, source);
      sent = resolved.values;
      if (resolved.missing.length)
        return {
          state: "waiting",
          message: `Waiting for ${resolved.missing.map((secret) => `the secret "${secret}"`).join(" and ")}. The site's owner can enter it for ${new URL(source.url).hostname} at ${consoleUrl(config, siteId)}`,
        };
      const { headers } = resolved;
      const response = yield* fetchJson(outbound, config, { url: source.url, headers });
      if (sent.length && containsSecret(JSON.stringify(response), sent))
        return yield* refuse(
          "upstream",
          "The response contains the secret that was sent, so it was not stored. Use a URL that does not repeat request headers.",
        );
      const message = yield* storeResponse(manifest, source, claimed, response);
      return { state: "ok", message };
    });
    const { state, message } = yield* outcomeOf(
      `Source ${name} of ${siteId} failed`,
      yield* Effect.exit(attempt),
    );
    if (state !== "waiting" && containsSecret(message, sent))
      return { state, message: "The details are left out because they contain a secret." };
    return { state, message };
  });

  /** Release the lease and plan the next run, unless another server took over meanwhile. */
  const finish = Effect.fnUntraced(function* (claimed: Claim, source: Source, outcome: Outcome) {
    const { row, leaseUntil } = claimed;
    const at = yield* now;
    const next = nextAfter(claimed, source, outcome, at)?.toISOString() ?? null;
    yield* run(control, [
      // `next_run_at` stays when it was changed during the run, by a publish or a new secret.
      sql`UPDATE sources SET lease_until = NULL, last_run_at = ${at.toISOString()},
            state = ${outcome.state}, message = ${outcome.message},
            next_run_at = CASE WHEN next_run_at = ${row.next_run_at} THEN ${next} ELSE next_run_at END
          WHERE site_id = ${row.site_id} AND name = ${row.name}
            AND lease_until = ${leaseUntil.toISOString()}`,
    ]);
  });

  /** Whether it ran: another server may have been faster, or the source may be gone. */
  const runScheduled = Effect.fn("Sources.runScheduled")(function* (siteId: string, name: string) {
    const claimed = yield* claim(siteId, name, sql`next_run_at <= ${yield* nowText}`, false);
    if (!claimed) return false;
    const site = yield* sites.get({ kind: "system", reason: "schedule" }, siteId);
    const manifest = yield* manifestOf(site);
    const source = manifest && sourceNamed(manifest, name);
    if (!manifest || !source) {
      yield* run(control, [sql`DELETE FROM sources WHERE site_id = ${siteId} AND name = ${name}`]);
      return false;
    }
    yield* finish(claimed, source, yield* refresh(manifest, source, claimed));
    return true;
  });

  const service: SourcesService = {
    ...secrets.service,

    refresh: Effect.fn("Sources.refresh")(function* (actor, siteId, name) {
      yield* Effect.fromResult(requireScope(actor, "write"));
      const site = yield* sites.get(actor, siteId, "editor");
      const manifest = yield* manifestOf(site);
      const source = manifest && sourceNamed(manifest, name);
      if (!manifest || !source)
        return yield* refuse(
          "not_found",
          `The ${site.liveVersion ? "published" : "draft"} site.json has no source "${name}".${site.liveVersion ? " Publish the version that adds it first." : ""}`,
        );

      yield* run(control, [
        sql`INSERT INTO sources (site_id, name, state, message)
            VALUES (${site.id}, ${name}, 'never_run', '') ON CONFLICT (site_id, name) DO NOTHING`,
      ]);
      const before = later(yield* now, -MANUAL_INTERVAL_MS).toISOString();
      // A waiting source sent nothing, so it can be tried as soon as the secret is there.
      const claimed = yield* claim(
        site.id,
        name,
        sql`last_run_at IS NULL OR last_run_at <= ${before} OR state = 'waiting'`,
        true,
      );
      if (!claimed)
        return yield* refuse(
          "too_many",
          `"${name}" is being refreshed or was refreshed a moment ago. Wait ${MANUAL_INTERVAL_MS / 1000} seconds, then look at its status.`,
          { retryAfterSeconds: MANUAL_INTERVAL_MS / 1000 },
        );
      const outcome = yield* refresh(manifest, source, claimed);
      yield* finish(claimed, source, outcome);
      yield* sites.unchecked.record(site.id, actor, "source.refreshed", {
        source: name,
        state: outcome.state,
      });
      return toStatus(name, source, yield* readRow(site.id, name));
    }),

    status: Effect.fn("Sources.status")(function* (actor, siteId) {
      const site = yield* sites.get(actor, siteId, "editor");
      const manifest = yield* manifestOf(site);
      const rows = yield* all<SourceRow>(
        control,
        sql`SELECT * FROM sources WHERE site_id = ${site.id}`,
      );
      return Object.entries(manifest?.sources ?? {}).map(([name, source]) =>
        toStatus(name, source, rows.find((row) => row.name === name) ?? null),
      );
    }),

    runDue: Effect.fn("Sources.runDue")(function* () {
      const at = yield* nowText;
      const due = yield* all<{ site_id: string; name: string }>(
        control,
        sql`SELECT sources.site_id, sources.name FROM sources JOIN sites ON sites.id = sources.site_id
            WHERE sources.next_run_at <= ${at}
              AND (sources.lease_until IS NULL OR sources.lease_until <= ${at})
              AND sites.trashed_at IS NULL AND sites.live_version IS NOT NULL
            ORDER BY sources.next_run_at LIMIT ${RUNS_PER_TICK}`,
      );
      const ran = yield* Effect.forEach(
        due,
        ({ site_id, name }) =>
          // The lease ends by itself, and then the source is tried again.
          contained(`Source ${name} of ${site_id} was not run`, runScheduled(site_id, name), false),
        { concurrency: CONCURRENT_RUNS },
      );
      return ran.filter(Boolean).length;
    }),
  };
  return service;
});

export const sourcesLayer = Layer.effect(Sources, make);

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
  const planned = row.next_run_at && dateOf(row.next_run_at);
  if (!scheduled || !planned || state !== "failed") return scheduled;
  if (manual) return planned;
  if (row.state !== "failed" || !row.last_run_at) return scheduled;
  const waited = planned.getTime() - dateOf(row.last_run_at).getTime();
  const delayed = later(now, Math.min(2 * waited, DAY_MS));
  return latest(delayed, scheduled);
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
