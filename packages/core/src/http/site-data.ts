/** `/_sites/data`: documents for the page's own scripts. The data service applies the rules. */
import type { Manifest } from "@agent-sites/format";
import { Effect, Redacted } from "effect";
import type { Actor, DataContext } from "../contracts.ts";
import { refuse } from "../errors.ts";
import { hashToken, newToken } from "../ids.ts";
import { readData, writeData, writesIn } from "../page-data.ts";
import { Settings } from "../ports.ts";
import { networkOf } from "./network.ts";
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

const write = Effect.fnUntraced(function* (visit: Visit, context: (actor: Actor) => DataContext) {
  const { request, origin, user } = visit;
  // A JSON body and a matching Origin: no other origin can send both without asking us first.
  yield* Effect.fromResult(requireSameOrigin(request, origin));
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? ""))
    return yield* refuse("invalid", "Send the writes with Content-Type: application/json.");
  const text = yield* readBody(() => request.text());
  const { writes } = yield* Effect.fromResult(writesIn(text));

  const { actor, newCookie } = user ? { actor: user, newCookie: undefined } : yield* visitor(visit);
  const written = yield* writeData(
    { ...context(actor), address: yield* addressKey(visit) },
    writes,
  );
  return json(
    written,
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

/**
 * Stands for the sender's address in the database. Keyed, because plain hashes of addresses are
 * reversed by trying them all, and different on each site.
 */
export const addressKey = Effect.fnUntraced(function* ({ request, site }: Visit) {
  const key = Redacted.value((yield* Settings).masterKey);
  return yield* hashToken(`agent-sites address\n${key}\n${site.id}\n${networkOf(request)}`);
});
