import { DurableObject } from "cloudflare:workers";
import {
  LibraryFailed,
  migrate,
  type Sql,
  type SqlResult,
  type SqlValue,
  type Statement,
  sqliteFailure,
} from "@agent-sites/core";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { Effect } from "effect";
import type { Reply } from "./site-sql.ts";

/** The documents of one site: one object, one SQLite database, one batch at a time. */
export class SiteData extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(() => Effect.runPromise(migrate(this.#own, "site_data")));
  }

  readonly #own: Sql = {
    dialect: "sqlite",
    batch: (statements) =>
      Effect.catchTag(
        Effect.try({
          try: () => this.#transaction(statements),
          catch: (cause) => new LibraryFailed({ cause }),
        }),
        "LibraryFailed",
        sqliteFailure,
      ),
  };

  #transaction(statements: readonly Statement[]): SqlResult[] {
    const { storage } = this.ctx;
    const { sql } = storage;
    const changesSoFar = () => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    return storage.transactionSync(() =>
      statements.map(({ sql: text, params = [] }): SqlResult => {
        const before = changesSoFar();
        const rows = sql.exec<Record<string, SqlValue>>(text, ...params).toArray();
        return { rows, changes: changesSoFar() - before };
      }),
    );
  }

  /** An error loses its class on the way back to the Worker, so a failed guard is a value. */
  batch(statements: Statement[]): Reply {
    return Effect.runSync(
      this.#own.batch(statements).pipe(
        Effect.map((results) => ({ results })),
        Effect.catchTag("GuardFailed", () => Effect.succeed("guard failed" as const)),
      ),
    );
  }
}
