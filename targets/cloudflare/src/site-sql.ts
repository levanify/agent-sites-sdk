/** The Worker's end of the Durable Object that keeps the documents of a site. */
import { certain, GuardFailed, type Sql, type SqlResult, type Statement } from "@agent-sites/core";
import type { DurableObjectNamespace, Rpc } from "@cloudflare/workers-types";
import { Effect } from "effect";

export type Reply = { results: SqlResult[] } | "guard failed";

/** What it answers to. `SiteData` is one. */
export interface SiteObject extends Rpc.DurableObjectBranded {
  batch(statements: Statement[]): Reply;
}

export const siteSql = (namespace: DurableObjectNamespace<SiteObject>, siteId: string): Sql => ({
  dialect: "sqlite",
  batch: (statements) =>
    Effect.flatMap(
      certain<Reply>(() => namespace.get(namespace.idFromName(siteId)).batch([...statements])),
      (reply) =>
        reply === "guard failed" ? Effect.fail(new GuardFailed()) : Effect.succeed(reply.results),
    ),
});
