/** `/_sites/data`: documents for the page's own scripts. The data service applies the rules. */
import { LIMITS, type Manifest } from "@agent-sites/format";
import { z } from "zod";
import type { Actor, DataContext, Document } from "../contracts.ts";
import { sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import {
  cookieName,
  json,
  methodNotAllowed,
  readCookie,
  requireSameOrigin,
  setCookie,
} from "./respond.ts";
import type { Visit } from "./site.ts";

const VISITOR = "site_visitor";
const VISITOR_COOKIE_SECONDS = 365 * 24 * 60 * 60;

/** Writes a minute by people without a role. */
const WRITES = { person: 60, address: 120, site: 600 };
/** Reports have their own counts, so a flood of page writes cannot silence them. */
const REPORTS = { address: 5, site: 20 };

const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const QueryInput = z.strictObject({
  where: z
    .record(
      z.string(),
      z.union([
        Scalar,
        z.strictObject({
          eq: Scalar.optional(),
          ne: Scalar.optional(),
          gt: Scalar.optional(),
          gte: Scalar.optional(),
          lt: Scalar.optional(),
          lte: Scalar.optional(),
          in: z.array(Scalar).optional(),
        }),
      ]),
    )
    .optional(),
  orderBy: z.string().optional(),
  direction: z.enum(["asc", "desc"]).optional(),
  limit: z.int().positive().optional(),
  cursor: z.string().optional(),
});

const data = z.record(z.string(), z.unknown());
const target = { collection: z.string(), id: z.string() };
const rev = z.int().optional();
const WritesInput = z.strictObject({
  writes: z
    .array(
      z.discriminatedUnion("op", [
        z.strictObject({ op: z.literal("create"), ...target, id: z.string().optional(), data }),
        z.strictObject({ op: z.literal("update"), ...target, data, rev }),
        z.strictObject({ op: z.literal("replace"), ...target, data, rev }),
        z.strictObject({ op: z.literal("upsert"), ...target, data }),
        z.strictObject({ op: z.literal("delete"), ...target, rev }),
      ]),
    )
    .min(1)
    .max(LIMITS.writesPerBatch),
});

function parse<T>(schema: z.ZodType<T>, text: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SiteError("invalid", `${what} is not valid JSON.`);
  }
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0] as z.core.$ZodIssue;
  throw new SiteError(
    "invalid",
    `${what}${issue.path.length ? ` at ${issue.path.join(".")}` : ""}: ${issue.message}`,
  );
}

export async function handleData(visit: Visit, manifest: Manifest): Promise<Response> {
  const { request, url, site, role, user } = visit;
  const service = visit.context.services.data;
  const context = (actor: Actor): DataContext => ({ siteId: site.id, manifest, actor, role });

  if (url.pathname === "/_sites/data") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return write(visit, context);
  }
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET", "HEAD");

  const ctx = context(user ?? (await visitor(visit)).actor);
  const [collection, id, ...rest] = url.pathname
    .slice("/_sites/data/".length)
    .split("/")
    .map(decode);
  if (!collection || id === "" || rest.length)
    throw new SiteError(
      "not_found",
      "Use /_sites/data/{collection} or /_sites/data/{collection}/{id}.",
    );
  if (id !== undefined) return json(forPage(visit, await service.get(ctx, collection, id)));
  if (url.searchParams.has("revision"))
    return json({ revision: await service.revision(ctx, collection) });
  const result = await service.query(
    ctx,
    collection,
    parse(QueryInput, url.searchParams.get("q") ?? "{}", "The query"),
  );
  return json({ ...result, documents: result.documents.map((found) => forPage(visit, found)) });
}

async function write(visit: Visit, context: (actor: Actor) => DataContext): Promise<Response> {
  const { request, origin, site, role, user } = visit;
  // A JSON body and a matching Origin: no other origin can send both without asking us first.
  requireSameOrigin(request, origin);
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? ""))
    throw new SiteError("invalid", "Send the writes with Content-Type: application/json.");
  const { writes } = parse(WritesInput, await request.text(), "The request body");

  const { actor, newCookie } = user ? { actor: user } : await visitor(visit);
  if (!role) {
    const person = actor.kind === "user" ? `user:${actor.userId}` : `visitor:${actor.visitorId}`;
    const add = writes.length;
    const allowed =
      (await withinLimits(visit.context, site.id, [
        { bucket: person, max: WRITES.person, add },
        { bucket: `address:${await addressKey(visit)}`, max: WRITES.address, add },
      ])) &&
      // Counted only now, so that what one person is refused does not use up everyone's share.
      (await withinLimits(visit.context, site.id, [{ bucket: "site", max: WRITES.site, add }]));
    if (!allowed)
      return json(
        { error: { code: "limit", message: "Too many changes at once. Try again in a minute." } },
        429,
        { "retry-after": "60" },
      );
  }
  const documents = await visit.context.services.data.write(context(actor), writes);
  return json(
    { documents: documents.map((written) => written && forPage(visit, written)) },
    200,
    newCookie
      ? {
          "set-cookie": setCookie(visit.context.config, VISITOR, newCookie, VISITOR_COOKIE_SECONDS),
        }
      : {},
  );
}

/**
 * The cookie is what proves "I created this", so only its hash is stored with documents, where
 * editors, agents and exports can see it.
 */
async function visitor(
  visit: Visit,
): Promise<{ actor: Extract<Actor, { kind: "visitor" }>; newCookie?: string }> {
  const cookie = readCookie(visit.request, cookieName(visit.context.config, VISITOR));
  const known = cookie && /^visitor_[0-9a-z]{40}$/.test(cookie) ? cookie : null;
  const token = known ?? newToken("visitor");
  const visitorId = (await hashToken(token)).slice(0, 32);
  return { actor: { kind: "visitor", visitorId }, ...(!known && { newCookie: token }) };
}

/** Pages learn what kind of writer it was, and a name only if the reader was added to the site. */
const forPage = (visit: Visit, document: Document) => ({
  id: document.id,
  rev: document.rev,
  data: document.data,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
  by: { origin: document.by.origin, label: visit.role ? document.by.label : null },
  mine: document.mine,
});

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new SiteError("invalid", "The address is not correctly encoded.");
  }
}

export async function mayReport(visit: Visit): Promise<boolean> {
  const bucket = `report-address:${await addressKey(visit)}`;
  return (
    (await withinLimits(visit.context, visit.site.id, [
      { bucket, max: REPORTS.address, add: 1 },
    ])) &&
    (await withinLimits(visit.context, visit.site.id, [
      { bucket: "report-site", max: REPORTS.site, add: 1 },
    ]))
  );
}

/**
 * Stands for the sender's address in the database. Keyed, because plain hashes of addresses are
 * reversed by trying them all, and different on each site. Targets set the header to one address
 * they vouch for; requests without one share a count.
 */
function addressKey({ context, request, site }: Visit): Promise<string> {
  const address = network(request.headers.get("x-forwarded-for") || "unknown");
  return hashToken(`agent-sites address\n${context.config.masterKey}\n${site.id}\n${address}`);
}

/** One IPv6 customer holds at least a /64 and can use a new address for every request. */
function network(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.toLowerCase().split("%")[0]?.split("::") ?? [];
  const before = head ? head.split(":") : [];
  const after = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - before.length - after.length);
  const groups = [...before, ...Array<string>(zeros).fill("0"), ...after];
  return groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":");
}

/** Counts in the site's own database, so the caps hold across servers and Workers. */
async function withinLimits(
  { ports }: Context,
  siteId: string,
  counts: { bucket: string; max: number; add: number }[],
): Promise<boolean> {
  const minute = ports.now().toISOString().slice(0, 16);
  const [, ...results] = await ports.siteData(siteId).batch([
    sql`DELETE FROM write_limits WHERE site_id = ${siteId} AND window_start < ${minute}`,
    ...counts.map(
      ({ bucket, add }) => sql`
        INSERT INTO write_limits (site_id, bucket, window_start, hits)
        VALUES (${siteId}, ${bucket}, ${minute}, ${add})
        ON CONFLICT (site_id, bucket) DO UPDATE SET hits = write_limits.hits + excluded.hits
        RETURNING hits`,
    ),
  ]);
  return counts.every(({ max }, index) => Number(results[index]?.rows[0]?.hits) <= max);
}
