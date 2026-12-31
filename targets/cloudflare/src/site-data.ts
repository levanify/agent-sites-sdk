import { DurableObject } from "cloudflare:workers";
import {
  GuardFailed,
  migrate,
  type Sql,
  type SqlResult,
  type SqlValue,
  type Statement,
} from "@agent-sites/core";
import type { DurableObjectNamespace, DurableObjectState } from "@cloudflare/workers-types";
import { Effect } from "effect";
import { isGuardFailure } from "./d1.ts";

type Reply = { results: SqlResult[] } | "guard failed";

/** The documents of one site: one object, one SQLite database, one batch at a time. */
export class SiteData extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    const own = replyToSql((statements) => Effect.sync(() => this.batch(statements)));
    ctx.blockConcurrencyWhile(() => Effect.runPromise(migrate(own, "site_data")));
  }

  /** An error loses its class on the way back to the Worker, so a failed guard is a value. */
  batch(statements: Statement[]): Reply {
    const { storage } = this.ctx;
    const { sql } = storage;
    const changesSoFar = () => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    try {
      const results = storage.transactionSync(() =>
        statements.map(({ sql: text, params = [] }): SqlResult => {
          const before = changesSoFar();
          const rows = sql.exec<Record<string, SqlValue>>(text, ...params).toArray();
          return { rows, changes: changesSoFar() - before };
        }),
      );
      return { results };
    } catch (error) {
      if (isGuardFailure(error)) return "guard failed";
      throw error;
    }
  }
}

export const siteSql = (namespace: DurableObjectNamespace<SiteData>, siteId: string): Sql =>
  replyToSql((statements) =>
    Effect.promise(async () => {
      const stub = namespace.get(namespace.idFromName(siteId));
      return (await stub.batch(statements)) as Reply;
    }),
  );

const replyToSql = (send: (statements: Statement[]) => Effect.Effect<Reply>): Sql => ({
  dialect: "sqlite",
  batch: (statements) =>
    Effect.flatMap(send(statements), (reply) =>
      reply === "guard failed" ? Effect.fail(new GuardFailed()) : Effect.succeed(reply.results),
    ),
});
