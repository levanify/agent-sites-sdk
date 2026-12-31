/** `/_sites/data`: documents for the page's own scripts. The data service applies the rules. */
import { explain, int, oneOf, reading, record } from "@agent-kit/product/effect/schema";
import { LIMITS, type Manifest } from "@agent-sites/format";
import { Effect, Redacted, Result, Schema } from "effect";
import { type Actor, Data, type DataContext, type Document } from "../contracts.ts";
import { withinLimits } from "../data/limits.ts";
import { refuse, type SiteError } from "../errors.ts";
import { hashToken, newToken } from "../ids.ts";
import { networkOf } from "../network.ts";
import { Settings, SiteData } from "../ports.ts";
import {
  cookieName,
  json,
  methodNotAllowed,
  readBody,
  readCookie,
  requireSameOrigin,
  setCookie,
} from "./respond.ts";
import type { Visit } from "./site.ts";

const VISITOR = "site_visitor";
const VISITOR_COOKIE_SECONDS = 365 * 24 * 60 * 60;

/** A minute. Reports have their own counts, so a flood of page writes cannot silence them. */
const REPORTS = { address: 5, site: 20 };

const Scalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]);
const QueryInput = Schema.Struct({
  where: Schema.optional(
    record(
      Schema.String,
      Schema.Union([
        Scalar,
        Schema.Struct({
          eq: Schema.optional(Scalar),
          ne: Schema.optional(Scalar),
          gt: Schema.optional(Scalar),
          gte: Schema.optional(Scalar),
          lt: Schema.optional(Scalar),
          lte: Schema.optional(Scalar),
          in: Schema.optional(Schema.Array(Scalar)),
        }),
      ]),
    ),
  ),
  orderBy: Schema.optional(Schema.String),
  direction: Schema.optional(Schema.Literals(["asc", "desc"])),
  limit: Schema.optional(int.check(Schema.isGreaterThan(0))),
  cursor: Schema.optional(Schema.String),
});

const data = record(Schema.String, Schema.Unknown);
const target = { collection: Schema.String, id: Schema.String };
const rev = Schema.optional(int);
const WritesInput = Schema.Struct({
  writes: Schema.Array(
    oneOf("op", [
      Schema.Struct({
        op: Schema.Literal("create"),
        ...{ ...target, id: Schema.optional(Schema.String), data },
      }),
      Schema.Struct({ op: Schema.Literal("update"), ...target, data, rev }),
      Schema.Struct({ op: Schema.Literal("replace"), ...target, data, rev }),
      Schema.Struct({ op: Schema.Literal("upsert"), ...target, data }),
      Schema.Struct({ op: Schema.Literal("delete"), ...target, rev }),
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(LIMITS.writesPerBatch)),
});

const parseJson = (text: string, what: string): Result.Result<unknown, SiteError> =>
  Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => refuse("invalid", `${what} is not valid JSON.`),
  });

function parse<S extends Schema.Decoder<unknown>>(
  schema: S,
  text: string,
  what: string,
): Result.Result<S["Type"], SiteError> {
  return Result.flatMap(parseJson(text, what), (value) =>
    Result.mapError(Schema.decodeUnknownResult(schema, reading)(value), (error) => {
      const [first] = explain(error);
      const where = first?.path.length ? ` at ${first.path.join(".")}` : "";
      return refuse("invalid", `${what}${where}: ${first?.message}`);
    }),
  );
}

export const handleData = Effect.fn("http.data")(function* (visit: Visit, manifest: Manifest) {
  const { request, url, site, role, user } = visit;
  const context = (actor: Actor): DataContext => ({
    siteId: site.id,
    manifest,
    actor,
    membership: role,
  });

  if (url.pathname === "/_sites/data") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return yield* write(visit, context);
  }
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET", "HEAD");

  return json(yield* readData(context(user ?? (yield* visitor(visit)).actor), url));
});

export const readData = Effect.fnUntraced(function* (ctx: DataContext, url: URL) {
  const service = yield* Data;
  const [collection, id, ...rest] = yield* Effect.fromResult(
    Result.all(url.pathname.slice("/_sites/data/".length).split("/").map(decode)),
  );
  if (!collection || id === "" || rest.length)
    return yield* refuse(
      "not_found",
      "Use /_sites/data/{collection} or /_sites/data/{collection}/{id}.",
    );
  if (id !== undefined) return forPage(ctx.membership, yield* service.get(ctx, collection, id));
  if (url.searchParams.has("revision"))
    return { revision: yield* service.revision(ctx, collection) };
  const query = parse(QueryInput, url.searchParams.get("q") ?? "{}", "The query");
  const result = yield* service.query(ctx, collection, yield* Effect.fromResult(query));
  return { ...result, documents: result.documents.map((found) => forPage(ctx.membership, found)) };
});

const write = Effect.fnUntraced(function* (visit: Visit, context: (actor: Actor) => DataContext) {
  const { request, origin, user } = visit;
  // A JSON body and a matching Origin: no other origin can send both without asking us first.
  yield* Effect.fromResult(requireSameOrigin(request, origin));
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? ""))
    return yield* refuse("invalid", "Send the writes with Content-Type: application/json.");
  const text = yield* readBody(() => request.text());
  const { writes } = yield* Effect.fromResult(parse(WritesInput, text, "The request body"));

  const { actor, newCookie } = user ? { actor: user, newCookie: undefined } : yield* visitor(visit);
  const documents = yield* (yield* Data).write(
    { ...context(actor), address: yield* addressKey(visit) },
    writes,
  );
  return json(
    { documents: documents.map((written) => written && forPage(visit.role, written)) },
    200,
    newCookie
      ? {
          "set-cookie": setCookie(yield* Settings, VISITOR, newCookie, VISITOR_COOKIE_SECONDS),
        }
      : {},
  );
});

/**
 * The cookie is what proves "I created this", so only its hash is stored with documents, where
 * editors, agents and exports can see it.
 */
const visitor = Effect.fnUntraced(function* ({ request }: Visit) {
  const cookie = readCookie(request, cookieName(yield* Settings, VISITOR));
  const known = cookie && /^visitor_[0-9a-z]{40}$/.test(cookie) ? cookie : null;
  const token = known ?? newToken("visitor");
  const visitorId = (yield* hashToken(token)).slice(0, 32);
  return { actor: { kind: "visitor", visitorId } as const, newCookie: known ? undefined : token };
});

/** Pages learn what kind of writer it was, and a name only if the site is shared with the reader. */
const forPage = (role: DataContext["membership"], document: Document) => ({
  id: document.id,
  rev: document.rev,
  data: document.data,
  createdAt: document.createdAt,
  updatedAt: document.updatedAt,
  by: { origin: document.by.origin, label: role ? document.by.label : null },
  mine: document.mine,
});

const decode = (segment: string): Result.Result<string, SiteError> =>
  Result.try({
    try: () => decodeURIComponent(segment),
    catch: () => refuse("invalid", "The address is not correctly encoded."),
  });

export const mayReport = Effect.fnUntraced(function* (visit: Visit) {
  const db = (yield* SiteData).of(visit.site.id);
  const bucket = `report-address:${yield* addressKey(visit)}`;
  const once = (counted: { bucket: string; max: number }) =>
    withinLimits(db, visit.site.id, [{ ...counted, add: 1 }]);
  return (
    (yield* once({ bucket, max: REPORTS.address })) &&
    (yield* once({ bucket: "report-site", max: REPORTS.site }))
  );
});

/**
 * Stands for the sender's address in the database. Keyed, because plain hashes of addresses are
 * reversed by trying them all, and different on each site.
 */
const addressKey = Effect.fnUntraced(function* ({ request, site }: Visit) {
  const key = Redacted.value((yield* Settings).masterKey);
  return yield* hashToken(`agent-sites address\n${key}\n${site.id}\n${networkOf(request)}`);
});
