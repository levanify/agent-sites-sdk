import { DurableObject } from "cloudflare:workers";
import {
  Changes,
  GuardFailed,
  migrate,
  raisesRevision,
  type Sql,
  type SqlResult,
  type SqlValue,
  type Statement,
} from "@agent-sites/core";
import type { DurableObjectNamespace, DurableObjectState } from "@cloudflare/workers-types";
import { isGuardFailure } from "./d1.ts";

type Reply = { results: SqlResult[] } | "guard failed";

/** The documents of one site: one object, one SQLite database, one batch at a time. */
export class SiteData extends DurableObject<unknown> {
  readonly #changes = new Changes();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(() =>
      migrate(
        replyToSql((s) => this.batch(s)),
        "site_data",
      ),
    );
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
      if (raisesRevision(statements)) this.#changes.tell("");
      return { results };
    } catch (error) {
      if (isGuardFailure(error)) return "guard failed";
      throw error;
    }
  }

  nextChange(ms: number): Promise<boolean> {
    return this.#changes.next("", ms);
  }
}

export const siteObject = (namespace: DurableObjectNamespace<SiteData>, siteId: string) =>
  namespace.get(namespace.idFromName(siteId));

export const siteSql = (namespace: DurableObjectNamespace<SiteData>, siteId: string): Sql =>
  replyToSql(async (statements) => {
    return (await siteObject(namespace, siteId).batch(statements)) as Reply;
  });

const replyToSql = (send: (statements: Statement[]) => Reply | Promise<Reply>): Sql => ({
  dialect: "sqlite",
  async batch(statements) {
    const reply = await send(statements);
    if (reply === "guard failed") throw new GuardFailed();
    return reply.results;
  },
});
