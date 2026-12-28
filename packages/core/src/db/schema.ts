/**
 * All tables. Plain SQL that SQLite and Postgres both accept, apart from `{bytes}`: a collation
 * that compares text by its bytes, which SQLite does already and Postgres must be told to.
 *
 * Migrations are append-only: never edit a step that has shipped, add the next. Servers that are
 * running have applied the step as it was, and would never see the change. A test holds their hashes.
 */
import { AUTH_TABLES } from "../auth/tables.ts";
import type { Sql, Statement } from "../ports.ts";
import { first } from "./sql.ts";

const CONTROL: string[][] = [
  [
    `CREATE TABLE guards (ok INTEGER NOT NULL CHECK (ok = 1))`,
    `CREATE TABLE sites (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, owner_id TEXT NOT NULL,
      visibility TEXT NOT NULL, draft_version INTEGER NOT NULL, live_version INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, trashed_at TEXT)`,
    `CREATE TABLE members (
      site_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, added_at TEXT NOT NULL,
      PRIMARY KEY (site_id, user_id))`,
    `CREATE INDEX members_by_user ON members (user_id)`,
    `CREATE TABLE invites (
      token_hash TEXT PRIMARY KEY, site_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL,
      invited_by TEXT NOT NULL, expires_at TEXT NOT NULL, accepted_at TEXT)`,
    `CREATE TABLE versions (
      site_id TEXT NOT NULL, number INTEGER NOT NULL, message TEXT NOT NULL, attribution TEXT NOT NULL,
      files TEXT NOT NULL, manifest TEXT NOT NULL, file_count INTEGER NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (site_id, number))`,
    `CREATE TABLE approved_hosts (
      site_id TEXT NOT NULL, host TEXT NOT NULL, approved_by TEXT NOT NULL, approved_at TEXT NOT NULL,
      PRIMARY KEY (site_id, host))`,
    `CREATE TABLE secrets (
      site_id TEXT NOT NULL, name TEXT NOT NULL, host TEXT NOT NULL, ciphertext TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY (site_id, name))`,
    `CREATE TABLE sources (
      site_id TEXT NOT NULL, name TEXT NOT NULL, next_run_at TEXT, lease_until TEXT, last_run_at TEXT,
      state TEXT NOT NULL, message TEXT NOT NULL, PRIMARY KEY (site_id, name))`,
    `CREATE INDEX sources_due ON sources (next_run_at)`,
    `CREATE TABLE transfers (
      token_hash TEXT PRIMARY KEY, site_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
      input TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT)`,
    `CREATE TABLE activity (
      id TEXT PRIMARY KEY, site_id TEXT NOT NULL, at TEXT NOT NULL, attribution TEXT NOT NULL,
      action TEXT NOT NULL, detail TEXT NOT NULL)`,
    `CREATE INDEX activity_by_site ON activity (site_id, at)`,
  ],
  // Every tick looks for old trash, and the lists of a person's sites and of reports are read often.
  [
    `CREATE INDEX sites_by_owner ON sites (owner_id)`,
    `CREATE INDEX sites_by_trashed ON sites (trashed_at)`,
    `CREATE INDEX invites_by_site ON invites (site_id)`,
    `CREATE INDEX activity_by_action ON activity (action, site_id, at)`,
  ],
  // With Agent Access, a site belongs to an organization and `members.user_id` holds principals.
  [
    `ALTER TABLE sites ADD COLUMN organization_id TEXT`,
    `CREATE INDEX sites_by_organization ON sites (organization_id)`,
  ],
  [
    // As the live version declares them. `changes` is the JSON of its `on`.
    `CREATE TABLE webhooks (
      site_id TEXT NOT NULL, name TEXT NOT NULL, collection TEXT NOT NULL, changes TEXT NOT NULL,
      next_run_at TEXT, lease_until TEXT, last_run_at TEXT, state TEXT NOT NULL,
      message TEXT NOT NULL, failures INTEGER NOT NULL, PRIMARY KEY (site_id, name))`,
    `CREATE INDEX webhooks_due ON webhooks (next_run_at)`,
    // What is still to be told. Ids sort by time. Documents are read when they are sent.
    `CREATE TABLE webhook_changes (
      site_id TEXT NOT NULL, webhook TEXT NOT NULL, id TEXT NOT NULL {bytes}, change TEXT NOT NULL,
      document_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (site_id, webhook, id))`,
  ],
  [
    // `proof` is what the DNS of `host` must show before the site is served there.
    `CREATE TABLE domains (
      site_id TEXT NOT NULL, host TEXT NOT NULL, proof TEXT NOT NULL, added_at TEXT NOT NULL,
      verified_at TEXT, PRIMARY KEY (site_id, host))`,
    // Any site may ask for a domain, and one has it.
    `CREATE UNIQUE INDEX domains_in_use ON domains (host) WHERE verified_at IS NOT NULL`,
  ],
  [
    // The documents of a site as they were, in `parts` files.
    `CREATE TABLE snapshots (
      site_id TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, revisions TEXT NOT NULL,
      parts INTEGER NOT NULL, documents INTEGER NOT NULL, PRIMARY KEY (site_id, id))`,
    // When to look next. Null: now.
    `ALTER TABLE sites ADD COLUMN snapshot_at TEXT`,
  ],
];

const SITE_DATA: string[][] = [
  [
    `CREATE TABLE guards (ok INTEGER NOT NULL CHECK (ok = 1))`,
    // `data` comes last: SQLite reads a large document's overflow pages to reach any column after it.
    `CREATE TABLE documents (
      site_id TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL {bytes}, rev INTEGER NOT NULL,
      author_id TEXT NOT NULL, attribution TEXT NOT NULL, outside INTEGER NOT NULL,
      created_at TEXT NOT NULL {bytes}, updated_at TEXT NOT NULL {bytes}, data TEXT NOT NULL,
      PRIMARY KEY (site_id, collection, id))`,
    // One row per filterable field per document. `value` sorts the way Query promises.
    `CREATE TABLE document_fields (
      site_id TEXT NOT NULL, collection TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL {bytes},
      id TEXT NOT NULL {bytes}, PRIMARY KEY (site_id, collection, field, value, id))`,
    // Covers "value of this field in this document"; without `field, value` sorting is quadratic.
    `CREATE INDEX document_fields_by_id ON document_fields (site_id, collection, id, field, value)`,
    // Caps on what people without a role may write. `bucket` names the visitor, or the whole site.
    `CREATE TABLE write_limits (
      site_id TEXT NOT NULL, bucket TEXT NOT NULL, window_start TEXT NOT NULL, hits INTEGER NOT NULL,
      PRIMARY KEY (site_id, bucket))`,
    `CREATE TABLE collections (
      site_id TEXT NOT NULL, collection TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY (site_id, collection))`,
  ],
];

export const MIGRATIONS = { control: CONTROL, site_data: SITE_DATA, auth: AUTH_TABLES } as const;
export type Schema = keyof typeof MIGRATIONS;

/**
 * Bring a database up to date. Safe to call on every start and from several servers at once: each
 * migration and its version row commit together, and the loser of a race sees the row and moves on.
 * Where both schemas share one database, `guards` is created only once.
 */
export async function migrate(
  db: Sql,
  schema: Schema,
  /** Only tests give fewer, to have a database as an older server left it. */
  migrations: string[][] = MIGRATIONS[schema],
): Promise<void> {
  await db.batch([
    {
      sql: `CREATE TABLE IF NOT EXISTS migrations (name TEXT NOT NULL, step INTEGER NOT NULL, PRIMARY KEY (name, step))`,
    },
  ]);
  const applied = async () =>
    Number(
      (
        await first<{ n: number }>(db, {
          sql: `SELECT COUNT(*) AS n FROM migrations WHERE name = ?`,
          params: [schema],
        })
      )?.n ?? 0,
    );
  for (let step = await applied(); step < migrations.length; step++) {
    const statements: Statement[] = (migrations[step] as string[]).map((text) => ({
      sql: text
        .replaceAll("{bytes}", db.dialect === "postgres" ? `COLLATE "C"` : "")
        .replace(/^CREATE TABLE guards/, "CREATE TABLE IF NOT EXISTS guards"),
    }));
    try {
      await db.batch([
        { sql: `INSERT INTO migrations (name, step) VALUES (?, ?)`, params: [schema, step] },
        ...statements,
      ]);
    } catch (error) {
      if ((await applied()) <= step) throw error;
    }
  }
}
