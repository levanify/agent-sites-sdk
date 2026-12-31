/**
 * What a cloud has to supply. Everything else lives in this package and is identical everywhere.
 * Adding a cloud means implementing these and passing `test/conformance.ts`.
 */

import { Context, type Effect, type Redacted, Schema } from "effect";
import type { SiteError } from "./errors.ts";

export type SqlValue = string | number | null;

export interface Statement {
  /** Uses `?` for parameters. At most 100 parameters, which is Cloudflare D1's limit. */
  sql: string;
  params?: SqlValue[] | undefined;
}

export interface SqlResult<Row = Record<string, SqlValue>> {
  rows: Row[];
  /** Rows inserted, updated or deleted. */
  changes: number;
}

/** Drivers fail with this when the CHECK on `guards` fails, whatever their database calls that. */
export class GuardFailed extends Schema.TaggedError<
  GuardFailed,
  { readonly brand: unique symbol }
>()("GuardFailed", {}) {}

/**
 * A SQL database reached through atomic batches: every statement commits or none does. There are no
 * interactive transactions because Cloudflare D1 has none. To make a batch conditional, start it
 * with `guard()` from `db/sql.ts`, which fails the batch when its condition does not hold.
 *
 * Shared SQL must run unchanged on SQLite and Postgres. Store JSON as TEXT, times as ISO strings,
 * booleans as 0/1.
 *
 * Drivers must: fail with `GuardFailed` when the CHECK on `guards` fails, and make every other
 * failure a defect; return COUNT(*) as a number; and run a batch as if no other batch ran at the
 * same time (Postgres: SERIALIZABLE, retrying serialization failures).
 */
export interface Sql {
  readonly dialect: "sqlite" | "postgres";
  batch(statements: Statement[]): Effect.Effect<SqlResult[], GuardFailed>;
}

/** Sites, shares, versions, jobs, activity. */
export class Control extends Context.Service<Control, Sql>()("@agent-sites/core/Control") {}

/** Documents of one site. A Durable Object per site on Cloudflare, the same database elsewhere. */
export class SiteData extends Context.Service<SiteData, { of(siteId: string): Sql }>()(
  "@agent-sites/core/SiteData",
) {}

export class Blobs extends Context.Service<
  Blobs,
  {
    put(key: string, bytes: Uint8Array): Effect.Effect<void>;
    get(key: string): Effect.Effect<Uint8Array | null>;
    delete(keys: string[]): Effect.Effect<void>;
  }
>()("@agent-sites/core/Blobs") {}

/** What stopped a request before there was an answer. `code` is the system's name for it. */
export class NoAnswer extends Schema.TaggedError<NoAnswer, { readonly brand: unique symbol }>()(
  "NoAnswer",
  { code: Schema.NullOr(Schema.String) },
) {}

/** From the error of a cloud's own `fetch`, or from what caused it. */
export function noAnswer(error: unknown): NoAnswer {
  for (let each = error; each instanceof Error; each = each.cause)
    if ("code" in each && typeof each.code === "string") return new NoAnswer({ code: each.code });
  return new NoAnswer({ code: null });
}

/** Sends one outbound request without following redirects. Node checks DNS and pins the address. */
export class Outbound extends Context.Service<
  Outbound,
  { send(request: Request): Effect.Effect<Response, SiteError | NoAnswer> }
>()("@agent-sites/core/Outbound") {}

export interface Config {
  /** Origin of the console, API and MCP endpoint, for example `https://sites.example.com`. */
  appOrigin: string;
  /** Sites are served from `{slug}.{sitesHost}`; include the port in development. Use a different
   * registrable domain from the console in production. */
  sitesHost: string;
  /** At least 32 random bytes, base64. Encrypts secrets. */
  masterKey: Redacted.Redacted;
}

export const consoleUrl = (config: Pick<Config, "appOrigin">, siteId: string) =>
  `${config.appOrigin}/sites/${siteId}`;

export class Settings extends Context.Service<Settings, Config>()("@agent-sites/core/Settings") {}

/** What a cloud has to supply. */
export type Ports = Control | SiteData | Blobs | Outbound;
