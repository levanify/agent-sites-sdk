import { waitUntil } from "cloudflare:workers";
import type { Blobs, Ports } from "@agent-sites/core";
import type { D1Database, DurableObjectNamespace, R2Bucket } from "@cloudflare/workers-types";
import { d1Sql } from "./d1.ts";
import { txtRecords } from "./dns.ts";
import { type SiteData, siteObject, siteSql } from "./site-data.ts";

export interface Bindings {
  DB: D1Database;
  SITE_DATA: DurableObjectNamespace<SiteData>;
  BLOBS: R2Bucket;
}

export const createPorts = (env: Bindings): Ports => ({
  control: d1Sql(env.DB),
  siteData: (siteId) => siteSql(env.SITE_DATA, siteId),
  nextChange: async (siteId, ms) => await siteObject(env.SITE_DATA, siteId).nextChange(ms),
  blobs: r2Blobs(env.BLOBS),
  // Workers have no private network to reach, and do not follow the redirects here.
  outbound: (request) => fetch(request, { redirect: "manual" }),
  txtRecords,
  now: () => new Date(),
  defer: (work) => waitUntil(work),
});

/** R2 deletes at most this many at once. */
const DELETE_LIMIT = 1_000;

const r2Blobs = (bucket: R2Bucket): Blobs => ({
  async put(key, bytes) {
    await bucket.put(key, bytes);
  },
  async get(key) {
    const object = await bucket.get(key);
    return object && new Uint8Array(await object.arrayBuffer());
  },
  async delete(keys) {
    for (let i = 0; i < keys.length; i += DELETE_LIMIT)
      await bucket.delete(keys.slice(i, i + DELETE_LIMIT));
  },
});
