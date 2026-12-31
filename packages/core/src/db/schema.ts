/**
 * All tables. Plain SQL that SQLite and Postgres both accept, apart from `{bytes}`: a collation
 * that compares text by its bytes, which SQLite does already and Postgres must be told to.
 *
 * Migrations are append-only: never edit a step that has shipped, add the next. Servers that are
 * running have applied the step as it was, and would never see the change. A test holds their hashes.
 */
import { Effect } from "effect";
import type { Sql, Statement } from "../ports.ts";
import { first, run } from "./sql.ts";

const CONTROL: string[][] = [
  [
    `CREATE TABLE guards (ok INTEGER NOT NULL CHECK (ok = 1))`,
    `CREATE TABLE sites (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, organization TEXT,
      draft_version INTEGER NOT NULL, live_version INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, trashed_at TEXT)`,
    `CREATE INDEX sites_by_organization ON sites (organization)`,
    // Every tick looks for old trash.
    `CREATE INDEX sites_by_trashed ON sites (trashed_at)`,
    // Who may do what. A principal is text from Agent Access: compared, and never taken apart.
    `CREATE TABLE shares (
      site_id TEXT NOT NULL, principal TEXT NOT NULL, role TEXT NOT NULL, added_at TEXT NOT NULL,
      PRIMARY KEY (site_id, principal))`,
    `CREATE INDEX shares_by_principal ON shares (principal)`,
    // Codes and sessions with which people open a site as themselves.
    `CREATE TABLE site_sessions (
      token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, site_id TEXT NOT NULL, person TEXT NOT NULL,
      expires_at TEXT NOT NULL)`,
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
      token_hash TEXT PRIMARY KEY, site_id TEXT NOT NULL, kind TEXT NOT NULL, person TEXT NOT NULL,
      agent TEXT, input TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT)`,
    `CREATE TABLE activity (
      id TEXT PRIMARY KEY, site_id TEXT NOT NULL, at TEXT NOT NULL, attribution TEXT NOT NULL,
      action TEXT NOT NULL, detail TEXT NOT NULL)`,
    `CREATE INDEX activity_by_site ON activity (site_id, at)`,
    `CREATE INDEX activity_by_action ON activity (action, site_id, at)`,
  ],
  [
    `CREATE TABLE publish_reviews (site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
     person TEXT NOT NULL, draft INTEGER NOT NULL, live INTEGER NOT NULL, destination TEXT NOT NULL,
     until_at TEXT NOT NULL, PRIMARY KEY(site_id,person))`,
  ],
  [
    // Files that are on their way to storage. A row stays if no version came of them.
    `CREATE TABLE unsaved_files (
      site_id TEXT NOT NULL, id TEXT NOT NULL, hashes TEXT NOT NULL, PRIMARY KEY (site_id, id))`,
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

export const MIGRATIONS = { control: CONTROL, site_data: SITE_DATA } as const;
export type Schema = keyof typeof MIGRATIONS;

/**
 * Bring a database up to date. Safe to call on every start and from several servers at once: each
 * migration and its version row commit together, and the loser of a race sees the row and moves on.
 * Where both schemas share one database, `guards` is created only once.
 */
export const migrate = Effect.fn("migrate")(function* (
  db: Sql,
  schema: Schema,
  /** Only tests give fewer, to have a database as an older server left it. */
  migrations: string[][] = MIGRATIONS[schema],
) {
  yield* run(db, [
    {
      sql: `CREATE TABLE IF NOT EXISTS migrations (name TEXT NOT NULL, step INTEGER NOT NULL, PRIMARY KEY (name, step))`,
    },
  ]);
  const applied = Effect.map(
    first<{ n: number }>(db, {
      sql: `SELECT COUNT(*) AS n FROM migrations WHERE name = ?`,
      params: [schema],
    }),
    (row) => Number(row?.n ?? 0),
  );
  for (let step = yield* applied; step < migrations.length; step++) {
    const statements: Statement[] = (migrations[step] as string[]).map((text) => ({
      sql: text
        .replaceAll("{bytes}", db.dialect === "postgres" ? `COLLATE "C"` : "")
        .replace(/^CREATE TABLE guards/, "CREATE TABLE IF NOT EXISTS guards"),
    }));
    const applying = run(db, [
      { sql: `INSERT INTO migrations (name, step) VALUES (?, ?)`, params: [schema, step] },
      ...statements,
    ]);
    // Another server may have been faster. Then its row is there.
    yield* Effect.catchCause(applying, (cause) =>
      Effect.flatMap(applied, (done) => (done > step ? Effect.void : Effect.failCause(cause))),
    );
  }
});
