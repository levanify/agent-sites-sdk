/**
 * Tells other services what changed. Changes are noted first and sent from there, so a service that
 * is down hears of them later. While one request is under way the next changes gather, so a busy
 * collection sends few, larger requests. Leases work as they do for sources.
 */
import { type ChangeKind, hostOf, type Webhook } from "@agent-sites/format";
import type { DocumentChange, WebhookStatus, WebhooksService } from "../contracts.ts";
import { type DocumentRow, eachIds, join, toDocument } from "../data/documents.ts";
import { all, chunks, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Context } from "../platform.ts";
import type { SqlResult } from "../ports.ts";
import { consoleUrl } from "../sites/access.ts";
import { postJson, toHeaders } from "../sources/fetch.ts";
import { createSecrets } from "../sources/secrets.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LEASE_MS = 5 * MINUTE;
/** For one claim. Workers stop deferred work after 30 seconds, and the next tick goes on. */
const WORK_MS = 20_000;
const CHANGES_PER_REQUEST = 100;
/** Reached only by large documents. One that is larger alone is sent alone. */
const REQUEST_CHARS = 1024 * 1024;
const GIVE_UP_AFTER = 3 * DAY;
/** The oldest are given up beyond this. */
const MOST_UNSENT = 10_000;
const WAITING_RETRY = 5 * MINUTE;
const RUNS_PER_TICK = 20;

interface WebhookRow {
  site_id: string;
  name: string;
  collection: string;
  changes: string;
  last_run_at: string | null;
  state: WebhookStatus["state"];
  message: string;
  failures: number;
}
interface ChangeRow {
  id: string;
  change: ChangeKind;
  document_id: string;
  at: string;
}
type Outcome = Pick<WebhookStatus, "state" | "message">;

export function createWebhooks(context: Context): WebhooksService {
  const { ports, config, services } = context;
  const { control } = ports;
  const { resolve } = createSecrets(context);

  /** Null when somebody else is sending, or there is nothing due. */
  async function claim(siteId: string, name: string) {
    const now = ports.now();
    const leaseUntil = new Date(now.getTime() + LEASE_MS).toISOString();
    const [update, read] = await control.batch([
      sql`UPDATE webhooks SET lease_until = ${leaseUntil} WHERE site_id = ${siteId} AND name = ${name}
          AND (lease_until IS NULL OR lease_until <= ${now.toISOString()})
          AND next_run_at <= ${now.toISOString()}`,
      sql`SELECT * FROM webhooks WHERE site_id = ${siteId} AND name = ${name}`,
    ]);
    if (!update?.changes) return null;
    return { row: read?.rows[0] as unknown as WebhookRow, leaseUntil };
  }

  async function send(siteId: string, name: string): Promise<boolean> {
    const claimed = await claim(siteId, name);
    if (!claimed) return false;
    const { row, leaseUntil } = claimed;
    const outcome = await run(row);
    const now = ports.now();
    const failures = outcome.state === "failed" ? row.failures + 1 : 0;
    const pause =
      outcome.state === "failed"
        ? Math.min(MINUTE * 2 ** (failures - 1), DAY)
        : outcome.state === "waiting"
          ? WAITING_RETRY
          : 0;
    await control.batch([
      sql`UPDATE webhooks SET lease_until = NULL, last_run_at = ${now.toISOString()},
            state = ${outcome.state}, message = ${outcome.message}, failures = ${failures},
            next_run_at = CASE WHEN EXISTS (
                SELECT 1 FROM webhook_changes WHERE site_id = ${siteId} AND webhook = ${name})
              THEN ${new Date(now.getTime() + pause).toISOString()} ELSE NULL END
          WHERE site_id = ${siteId} AND name = ${name} AND lease_until = ${leaseUntil}`,
    ]);
    return true;
  }

  /** Never throws: every failure becomes the webhook's state and message. */
  async function run(row: WebhookRow): Promise<Outcome> {
    try {
      return await sendChanges(row);
    } catch (error) {
      if (error instanceof SiteError) return { state: "failed", message: error.message };
      // Only the name: the message of a database error can quote document contents.
      console.error(`Webhook ${row.name} of ${row.site_id} failed: ${(error as Error).name}`);
      return {
        state: "failed",
        message: "Sending failed because of a problem on this server. It is tried again later.",
      };
    }
  }

  async function sendChanges({ site_id: siteId, name }: WebhookRow): Promise<Outcome> {
    const site = await services.sites.get({ kind: "system", reason: "schedule" }, siteId);
    const manifest =
      site.liveVersion &&
      (await services.sites.unchecked.version(siteId, site.liveVersion)).manifest;
    const webhook = manifest && Object.hasOwn(manifest.webhooks, name) && manifest.webhooks[name];
    if (!webhook) return { state: "never_run", message: "" };

    const old = new Date(ports.now().getTime() - GIVE_UP_AFTER).toISOString();
    const [dropped] = await control.batch([
      sql`DELETE FROM webhook_changes WHERE site_id = ${siteId} AND webhook = ${name}
          AND (at < ${old} OR id <= (
            SELECT id FROM webhook_changes WHERE site_id = ${siteId} AND webhook = ${name}
            ORDER BY id DESC LIMIT 1 OFFSET ${MOST_UNSENT}))`,
    ]);
    const lost = dropped?.changes
      ? ` Gave up on ${plural(dropped.changes)} that could not be sent in time.`
      : "";

    const host = hostOf(webhook);
    if (!(await services.sites.unchecked.approvedHosts(siteId)).includes(host))
      return {
        state: "waiting",
        message: `Waiting for the site's owner to allow ${host} at ${consoleUrl(config, siteId)}${lost && `.${lost}`}`,
      };
    const { url, headers, missing } = await prepare(siteId, host, webhook);
    if (missing.length)
      return {
        state: "waiting",
        message: `Waiting for ${missing.map((secret) => `the secret "${secret}"`).join(" and ")}. The site's owner can enter it for ${host} at ${consoleUrl(config, siteId)}${lost && `.${lost}`}`,
      };

    const until = ports.now().getTime() + WORK_MS;
    let sent = 0;
    do {
      const changes = await all<ChangeRow>(
        control,
        sql`SELECT id, change, document_id, at FROM webhook_changes
            WHERE site_id = ${siteId} AND webhook = ${name} ORDER BY id LIMIT ${CHANGES_PER_REQUEST}`,
      );
      if (!changes.length) break;
      const entries = await describe(siteId, webhook.collection, changes);
      const body = JSON.stringify({
        webhook: name,
        site: { id: site.id, name: site.name, url: site.url },
        collection: webhook.collection,
        // Chat services show this line. No contents, which visitors could fill with their markup.
        text: `${site.name}: ${count(entries)} in ${webhook.collection}. ${site.url}`,
        changes: entries,
      });
      await postJson(ports.outbound, config, { url, headers, body });
      await control.batch(
        eachIds(
          entries.map(({ key }) => key),
          (list) =>
            join(
              sql`DELETE FROM webhook_changes WHERE site_id = ${siteId} AND webhook = ${name} AND id IN`,
              list,
            ),
        ),
      );
      sent += entries.length;
    } while (ports.now().getTime() < until);
    if (lost && !sent) return { state: "failed", message: lost.trim() };
    return { state: "ok", message: `Sent ${plural(sent)}.${lost}` };
  }

  async function prepare(siteId: string, host: string, { url, headers }: Webhook) {
    const address = await resolve(siteId, host, { url });
    const others = await resolve(siteId, host, headers);
    return {
      url: address.texts.url?.value ?? "",
      headers: toHeaders(others),
      missing: [...new Set([...address.missing, ...others.missing])],
    };
  }

  /** As many of the changes as fit, each with its document as it is now. */
  async function describe(siteId: string, collection: string, changes: ChangeRow[]) {
    const ids = [...new Set(changes.map((change) => change.document_id))];
    const results = await ports
      .siteData(siteId)
      .batch(
        eachIds(ids, (list) =>
          join(
            sql`SELECT * FROM documents WHERE site_id = ${siteId} AND collection = ${collection} AND id IN`,
            list,
          ),
        ),
      );
    const rows = results.flatMap(({ rows }) => rows) as unknown as DocumentRow[];
    const stored = new Map(rows.map((row) => [row.id, row]));
    const entries = [];
    let size = 0;
    for (const { id: key, change, document_id: id, at } of changes) {
      const row = stored.get(id);
      size += row?.data.length ?? 0;
      if (entries.length && size > REQUEST_CHARS) break;
      const { rev, data, createdAt, updatedAt, by } = (row && toDocument(row, "")) ?? {};
      const document = row
        ? { id, rev, data, createdAt, updatedAt, by: { origin: by?.origin, label: by?.label } }
        : null;
      entries.push({ key, change, id, at, document });
    }
    return entries;
  }

  return {
    async status(actor, siteId) {
      const site = await services.sites.get(actor, siteId, "editor");
      const version = site.liveVersion ?? site.draftVersion;
      if (!version) return [];
      const { manifest } = await services.sites.unchecked.version(site.id, version);
      if (!Object.keys(manifest.webhooks).length) return [];
      const [rows, unsent] = (await control.batch([
        sql`SELECT * FROM webhooks WHERE site_id = ${site.id}`,
        sql`SELECT webhook, COUNT(*) AS n FROM webhook_changes WHERE site_id = ${site.id} GROUP BY webhook`,
      ])) as [SqlResult<WebhookRow>, SqlResult<{ webhook: string; n: number }>];
      return Object.entries(manifest.webhooks).map(([name, webhook]) => {
        const row = rows.rows.find((row) => row.name === name);
        return {
          name,
          collection: webhook.collection,
          on: webhook.on,
          host: hostOf(webhook),
          state: row?.state ?? "never_run",
          message: row?.message || "Nothing has been sent yet.",
          lastRunAt: row?.last_run_at ?? null,
          unsent: unsent.rows.find(({ webhook }) => webhook === name)?.n ?? 0,
        };
      });
    },

    async changed(siteId, changes) {
      try {
        const rows = await all<WebhookRow>(
          control,
          sql`SELECT * FROM webhooks WHERE site_id = ${siteId}`,
        );
        const at = ports.now().toISOString();
        const batch = newId("");
        const names: string[] = [];
        for (const row of rows) {
          const wanted = JSON.parse(row.changes) as ChangeKind[];
          const news = changes.filter(
            ({ collection, change }) => collection === row.collection && wanted.includes(change),
          );
          if (!news.length) continue;
          names.push(row.name);
          await control.batch([
            ...note(siteId, row.name, news, at, batch),
            due(siteId, row.name, at),
          ]);
        }
        await Promise.all(names.map((name) => send(siteId, name)));
      } catch (error) {
        console.error(`Webhooks of ${siteId} were not told: ${(error as Error).name}`);
      }
    },

    async sendDue() {
      const now = ports.now().toISOString();
      const rows = await all<{ site_id: string; name: string }>(
        control,
        sql`SELECT webhooks.site_id, webhooks.name FROM webhooks JOIN sites ON sites.id = webhooks.site_id
            WHERE webhooks.next_run_at <= ${now}
              AND (webhooks.lease_until IS NULL OR webhooks.lease_until <= ${now})
              AND sites.trashed_at IS NULL
            ORDER BY webhooks.next_run_at LIMIT ${RUNS_PER_TICK}`,
      );
      const sent = await Promise.all(
        rows.map(({ site_id, name }) =>
          send(site_id, name).catch((error) => {
            // The lease ends by itself, and then it is tried again.
            console.error(`Webhook ${name} of ${site_id} was not run: ${(error as Error).name}`);
            return false;
          }),
        ),
      );
      return sent.filter(Boolean).length;
    },
  };
}

const note = (siteId: string, name: string, news: DocumentChange[], at: string, batch: string) =>
  chunks(
    news.map(({ id, change }, index) => [
      siteId,
      name,
      `${at}${batch}_${String(index).padStart(3, "0")}`,
      change,
      id,
      at,
    ]),
    16,
  ).map((rows) => ({
    sql: `INSERT INTO webhook_changes (site_id, webhook, id, change, document_id, at)
      VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
    params: rows.flat(),
  }));

/** A time that is set already stays: it is now being sent, or waits after a failure. */
const due = (siteId: string, name: string, at: string) =>
  sql`UPDATE webhooks SET next_run_at = ${at}
    WHERE site_id = ${siteId} AND name = ${name} AND next_run_at IS NULL`;

const plural = (changes: number) => `${changes} ${changes === 1 ? "change" : "changes"}`;

/** `2 added, 1 deleted` */
function count(entries: { change: ChangeKind }[]): string {
  const words = { create: "added", update: "changed", delete: "deleted" };
  return (Object.keys(words) as ChangeKind[])
    .map((kind) => [entries.filter(({ change }) => change === kind).length, words[kind]] as const)
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(", ");
}
