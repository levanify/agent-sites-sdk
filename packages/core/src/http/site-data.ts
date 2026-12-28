/** `/_sites/data`: documents for the page's own scripts. The data service applies the rules. */
import { LIMITS, type Manifest } from "@agent-sites/format";
import { z } from "zod";
import type { Actor, DataContext, DataService, Document } from "../contracts.ts";
import { withinLimits } from "../data/limits.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newToken } from "../ids.ts";
import { networkOf } from "../network.ts";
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

/** A minute. Reports have their own counts, so a flood of page writes cannot silence them. */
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

const RevisionsInput = z
  .record(z.string(), z.int().nullable())
  .refine((known) => Object.keys(known).length <= LIMITS.collections, "too many collections");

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
  const { request, url, site, membership, user } = visit;
  const service = visit.context.services.data;
  const address = await addressKey(visit);
  const context = (actor: Actor): DataContext => ({
    ...{ siteId: site.id, manifest, actor, membership, address },
  });

  if (url.pathname === "/_sites/data" && request.method === "POST") return write(visit, context);
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET", "HEAD");

  const ctx = context(user ?? (await visitor(visit)).actor);
  if (url.pathname === "/_sites/data") {
    const known = parse(RevisionsInput, url.searchParams.get("since") ?? "", "since");
    return json({ revisions: await service.changes(ctx, known) });
  }
  return json(await readData(service, ctx, url));
}

/** What a page gets for `/_sites/data/{collection}` and what comes after it. */
export async function readData(service: DataService, ctx: DataContext, url: URL): Promise<object> {
  const [collection, id, ...rest] = url.pathname
    .slice("/_sites/data/".length)
    .split("/")
    .map(decode);
  if (!collection || id === "" || rest.length)
    throw new SiteError(
      "not_found",
      "Use /_sites/data/{collection} or /_sites/data/{collection}/{id}.",
    );
  if (id !== undefined) return forPage(ctx, await service.get(ctx, collection, id));
  if (url.searchParams.has("revision"))
    return { revision: await service.revision(ctx, collection) };
  const result = await service.query(
    ctx,
    collection,
    parse(QueryInput, url.searchParams.get("q") ?? "{}", "The query"),
  );
  return { ...result, documents: result.documents.map((found) => forPage(ctx, found)) };
}

async function write(visit: Visit, context: (actor: Actor) => DataContext): Promise<Response> {
  const { request, origin, user } = visit;
  // A JSON body and a matching Origin: no other origin can send both without asking us first.
  requireSameOrigin(request, origin);
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? ""))
    throw new SiteError("invalid", "Send the writes with Content-Type: application/json.");
  const { writes } = parse(WritesInput, await request.text(), "The request body");

  const { actor, newCookie } = user ? { actor: user } : await visitor(visit);
  const documents = await visit.context.services.data.write(context(actor), writes);
  return json(
    { documents: documents.map((written) => written && forPage(context(actor), written)) },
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
const forPage = ({ membership }: DataContext, document: Document) => ({
  id: document.id,
  rev: document.rev,
  data: document.data,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
  by: { origin: document.by.origin, label: membership ? document.by.label : null },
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
    (await withinLimits(visit.context.ports, visit.site.id, [
      { bucket, max: REPORTS.address, add: 1 },
    ])) &&
    (await withinLimits(visit.context.ports, visit.site.id, [
      { bucket: "report-site", max: REPORTS.site, add: 1 },
    ]))
  );
}

/**
 * Stands for the sender's address in the database. Keyed, because plain hashes of addresses are
 * reversed by trying them all, and different on each site.
 */
function addressKey({ context, request, site }: Visit): Promise<string> {
  const network = networkOf(request);
  return hashToken(`agent-sites address\n${context.config.masterKey}\n${site.id}\n${network}`);
}
