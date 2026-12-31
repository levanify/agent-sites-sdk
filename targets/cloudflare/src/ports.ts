/** What Cloudflare supplies: D1, a Durable Object for each site, R2 and its own `fetch`. */
import { Blobs, Control, certain, noAnswer, Outbound, SiteData } from "@agent-sites/core";
import type { D1Database, DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";
import { Effect, Layer } from "effect";
import { d1Sql } from "./d1.ts";
import { type SiteObject, siteSql } from "./site-sql.ts";

export interface Bindings {
  DB: D1Database;
  SITE_DATA: DurableObjectNamespace<SiteObject>;
  BLOBS: R2Bucket;
}

export const portsLayer = (env: Bindings) =>
  Layer.mergeAll(
    Layer.succeed(Control, d1Sql(env.DB)),
    Layer.succeed(SiteData, { of: (siteId) => siteSql(env.SITE_DATA, siteId) }),
    Layer.succeed(Blobs, r2Blobs(env.BLOBS)),
    // Workers have no private network to reach, and do not follow the redirects here.
    Layer.succeed(Outbound, {
      send: (request) =>
        Effect.tryPromise({
          try: () => fetch(request, { redirect: "manual" }),
          catch: noAnswer,
        }),
    }),
  );

/** R2 deletes at most this many at once. */
const DELETE_LIMIT = 1_000;

const r2Blobs = (bucket: R2Bucket): Blobs["Service"] => ({
  put: (key, bytes) => Effect.asVoid(certain(() => bucket.put(key, bytes))),
  get: Effect.fnUntraced(function* (key) {
    const object = yield* certain(() => bucket.get(key));
    return object && new Uint8Array(yield* certain(() => object.arrayBuffer()));
  }),
  delete: Effect.fnUntraced(function* (keys) {
    for (let i = 0; i < keys.length; i += DELETE_LIMIT)
      yield* certain(() => bucket.delete(keys.slice(i, i + DELETE_LIMIT)));
  }),
});
