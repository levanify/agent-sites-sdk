import type { AccessSettings } from "@agent-access/client";

/**
 * What a cloud has to supply. Everything else lives in this package and is identical everywhere.
 * Adding a cloud means implementing these and passing `test/conformance.ts`.
 */

export type SqlValue = string | number | null;

export interface Statement {
  /** Uses `?` for parameters. At most 100 parameters, which is Cloudflare D1's limit. */
  sql: string;
  params?: SqlValue[];
}

export interface SqlResult<Row = Record<string, SqlValue>> {
  rows: Row[];
  /** Rows inserted, updated or deleted. */
  changes: number;
}

/**
 * A SQL database reached through atomic batches: every statement commits or none does. There are no
 * interactive transactions because Cloudflare D1 has none. To make a batch conditional, start it
 * with `guard()` from `db/sql.ts`, which fails the batch when its condition does not hold.
 *
 * Shared SQL must run unchanged on SQLite and Postgres. Store JSON as TEXT, times as ISO strings,
 * booleans as 0/1.
 *
 * Drivers must: throw `GuardFailed` when the CHECK on `guards` fails; return COUNT(*) as a number;
 * and run a batch as if no other batch ran at the same time (Postgres: SERIALIZABLE, retrying
 * serialization failures).
 */
export interface Sql {
  readonly dialect: "sqlite" | "postgres";
  batch(statements: Statement[]): Promise<SqlResult[]>;
}

export interface Blobs {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(keys: string[]): Promise<void>;
}

/** Sends one outbound request without following redirects. Node checks DNS and pins the address. */
export type Outbound = (request: Request) => Promise<Response>;

export interface Ports {
  /** Accounts, sites, versions, jobs, activity. */
  control: Sql;
  /** Documents of one site. A Durable Object per site on Cloudflare, the same database elsewhere. */
  siteData(siteId: string): Sql;
  /**
   * True once somebody changes the documents of the site, false when `ms` have passed first or the
   * server is stopping. True may come without a change. `Changes` in `data/changes.ts` does it.
   */
  nextChange(siteId: string, ms: number): Promise<boolean>;
  blobs: Blobs;
  outbound: Outbound;
  now(): Date;
  /** The TXT records of a name in public DNS, each as one string. Empty when it has none. */
  txtRecords(name: string): Promise<string[]>;
  /** Run work after the response where the platform needs to be told (Workers `waitUntil`). */
  defer(work: Promise<unknown>): void;
}

export interface Config {
  /** Origin of the console, API and MCP endpoint, for example `https://sites.example.com`. */
  appOrigin: string;
  /** Sites are served from `{slug}.{sitesHost}`; include the port in development. Use a different
   * registrable domain from the console in production. */
  sitesHost: string;
  /** At least 32 random bytes, base64. Signs sessions and encrypts secrets. */
  masterKey: string;
  /** Signs the holder in as the server's owner. Needed for first sign-in. Unused with `access`. */
  ownerKey: string;
  /** Any OpenID Connect provider: Entra ID, Okta, Google, Cognito, Keycloak. */
  oidc?: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    label?: string;
    allowedDomains?: string[];
  };
  /** Agent Access, which then has the people, organizations and agents instead of this server. */
  access?: AccessSettings;
}
