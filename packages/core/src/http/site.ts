/** Everything on `{slug}.{sitesHost}` and `{slug}--draft.{sitesHost}`. Site files are untrusted. */
import { CLIENT_JS } from "@agent-sites/client";
import { findFile } from "@agent-sites/format";
import { Effect } from "effect";
import {
  type Role,
  Sessions,
  type Site,
  Sites,
  type UserActor,
  type Version,
} from "../contracts.ts";
import { newId, newToken } from "../ids.ts";
import { Settings } from "../ports.ts";
import { atLeast } from "../who.ts";
import { fileResponse } from "./files.ts";
import { nameOf } from "./open.ts";
import { notFoundPage, page } from "./page.tsx";
import {
  answered,
  cookieName,
  json,
  limitBody,
  methodNotAllowed,
  type Origins,
  readBody,
  readCookie,
  redirect,
  requireSameOrigin,
  returnPath,
  setCookie,
  siteOrigin,
} from "./respond.ts";
import { addressKey, handleData } from "./site-data.ts";

const SESSION = "site_session";
const SIGN_IN_STATE = "site_signin";
const BODY_BYTES = 5 * 1024 * 1024;

/** One request to a site's address. Identity and role are looked up afresh each time. */
interface Arrival {
  config: Origins;
  request: Request;
  url: URL;
  /** The site's own origin, live or draft. */
  origin: string;
  slug: string;
  /** Null where there is no site, which only someone who signed in may be told. */
  site: Site | null;
  draft: boolean;
  user: UserActor | null;
}

/** An arrival that may see the site. */
export interface Visit extends Arrival {
  site: Site;
  /** Null for visitors, and for signed-in people it is not shared with. */
  role: Role | null;
  /** Everybody on the internet may see it. */
  open: boolean;
}

export const handleSite = Effect.fn("http.site")(function* (
  request: Request,
  slug: string,
  draft: boolean,
) {
  const path = new URL(request.url).pathname;
  const api = path === "/_sites/me" || /^\/_sites\/data(\/|$)/.test(path);
  const response = yield* answered(route(request, slug, draft), request, api);
  const headers = new Headers(response.headers);
  const defaults = {
    "content-security-policy": contentSecurityPolicy([]),
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
  };
  for (const [name, value] of Object.entries(defaults))
    if (!headers.has(name)) headers.set(name, value);
  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    headers,
  });
});

const route = Effect.fnUntraced(function* (incoming: Request, slug: string, draft: boolean) {
  const config = yield* Settings;
  const sites = yield* Sites;
  const request = yield* Effect.fromResult(limitBody(incoming, BODY_BYTES));
  // A service worker would outlive a rollback, a change of permission and the site itself.
  if (request.headers.get("service-worker"))
    return new Response("Service workers are not available on sites.\n", { status: 403 });

  const url = new URL(request.url);
  const reading = request.method === "GET" || request.method === "HEAD";

  if (url.pathname === "/_sites/client.js")
    return reading
      ? new Response(CLIENT_JS, {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "cache-control": "public, max-age=300",
          },
        })
      : methodNotAllowed("GET", "HEAD");

  const site = yield* sites.unchecked.find(slug);
  const token = readCookie(request, cookieName(config, SESSION));
  const user = site && token ? yield* (yield* Sessions).user(site.id, token) : null;
  const origin = siteOrigin(config, slug, draft);
  const arrival: Arrival = { config, request, url, origin, slug, site, draft, user };

  // These work without access: they are how someone gets it, or gives it up.
  switch (url.pathname) {
    case "/_sites/signin":
      return request.method === "GET"
        ? startSignIn(arrival, returnPath(url.searchParams.get("return")))
        : methodNotAllowed("GET");
    case "/_sites/session":
      return request.method === "GET" ? yield* finishSignIn(arrival) : methodNotAllowed("GET");
    case "/_sites/signout":
      return request.method === "POST" ? yield* signOut(arrival, token) : methodNotAllowed("POST");
  }

  const opening = site && (yield* sites.unchecked.opening(site, draft, user));
  if (!site || !opening?.mayOpen) return refuse(arrival);
  const { role } = opening;
  const open = !draft && (yield* sites.unchecked.isPublic(site));
  const visit: Visit = { ...arrival, site, role, open };

  if (url.pathname === "/_sites/report" && visit.open) return yield* report(visit);

  const number = draft ? site.draftVersion : site.liveVersion;
  if (!number)
    return page({
      status: 404,
      title: draft ? "Nothing here yet" : "Not published yet",
      text: draft
        ? "This site has no files yet."
        : "The people making this site have not published it. Come back later.",
      ...(!draft &&
        atLeast(role, "editor") && {
          link: { href: siteOrigin(config, slug, true), label: "Open the draft" },
        }),
    });
  const version = yield* sites.unchecked.version(site.id, number);

  if (url.pathname === "/_sites/me")
    return reading
      ? json({ signedIn: user !== null, name: user?.name ?? null, role })
      : methodNotAllowed("GET", "HEAD");
  if (/^\/_sites\/data(\/|$)/.test(url.pathname)) return yield* handleData(visit, version.manifest);
  if (/^\/_sites(\/|$)/.test(url.pathname)) return notFoundPage();
  return reading ? yield* serveFile(visit, version) : methodNotAllowed("GET", "HEAD");
});

const serveFile = Effect.fnUntraced(function* (visit: Visit, version: Version) {
  const { request, site, open, url } = visit;
  const sites = yield* Sites;
  const file = findFile(version.files, url.pathname, version.manifest.fallback);
  if (!file) return notFoundPage();
  if (file.isFolder && !url.pathname.endsWith("/"))
    return new Response(null, {
      status: 308,
      // Not remembered by browsers: the next version may have a file here.
      headers: {
        location: `${visit.origin}${url.pathname}/${url.search}`,
        "cache-control": "no-store",
      },
    });
  const approved = version.manifest.hosts.length
    ? yield* sites.unchecked.approvedHosts(site.id)
    : [];
  return yield* fileResponse(request, file, sites.unchecked.readFile(site.id, file.entry), {
    "content-security-policy": contentSecurityPolicy(
      version.manifest.hosts.filter((host) => approved.includes(host)),
    ),
    "cache-control": `${open ? "public" : "private"}, no-cache`,
    // Sibling sites count as "same site", so browsers would send them our cookie. Only a public
    // file may be loaded from elsewhere.
    ...(open && { "cross-origin-resource-policy": "cross-origin", "x-robots-tag": "all" }),
  });
});

function contentSecurityPolicy(hosts: string[]): string {
  const outside = hosts.map((host) => ` https://${host}`).join("");
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${outside}`,
    `style-src 'self' 'unsafe-inline'${outside}`,
    `img-src 'self' data: blob:${outside}`,
    `font-src 'self'${outside}`,
    `connect-src 'self'${outside}`,
    "frame-ancestors 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

/**
 * Someone without access, or an address without a site: strangers sign in, everyone else is told
 * whom to ask. A stranger gets the same answer for both, so that nobody can find out which private
 * sites exist.
 */
function refuse(arrival: Arrival): Response {
  const { request, url, user } = arrival;
  const path = url.pathname + url.search;
  const mode = request.headers.get("sec-fetch-mode");
  const opensPage = request.method === "GET" && (mode === null || mode === "navigate");
  if (!user && opensPage && !url.pathname.startsWith("/_sites/")) return startSignIn(arrival, path);
  if (url.pathname.startsWith("/_sites/"))
    return json(
      {
        error: user
          ? { code: "forbidden", message: "You no longer have access to this site." }
          : { code: "unauthorized", message: "Reload the page to sign in." },
      },
      user ? 403 : 401,
    );
  return page({
    status: user ? 403 : 401,
    title: user ? "You do not have access" : "Please sign in",
    text: user
      ? `You are signed in as ${nameOf(user)}. Ask the site's owner to share it with you.`
      : "This site is only open to people it has been shared with.",
    link: {
      href: `/_sites/signin?return=${encodeURIComponent(path)}`,
      label: user ? "Sign in again" : "Sign in",
    },
  });
}

/**
 * `state` ties the code that comes back to this browser. It is reused while it lasts, so two tabs
 * opened together can both finish.
 */
function startSignIn(arrival: Arrival, returnTo: string): Response {
  const { config } = arrival;
  const state = readCookie(arrival.request, cookieName(config, SIGN_IN_STATE)) ?? newToken("state");
  const open = new URL(`${config.appOrigin}/open/${arrival.slug}`);
  open.searchParams.set("return", returnTo);
  open.searchParams.set("state", state);
  if (arrival.draft) open.searchParams.set("draft", "1");
  return redirect(open.href, { "set-cookie": setCookie(config, SIGN_IN_STATE, state, 600) });
}

const finishSignIn = Effect.fnUntraced(function* (arrival: Arrival) {
  const { url, site, request, config, origin } = arrival;
  const returnTo = returnPath(url.searchParams.get("return"));
  const expected = readCookie(request, cookieName(config, SIGN_IN_STATE));
  const session =
    site && expected && expected === url.searchParams.get("state")
      ? yield* (yield* Sessions).redeem(site.id, url.searchParams.get("code") ?? "")
      : null;
  if (!session)
    return page({
      status: 400,
      title: "That sign-in link has expired",
      text: "Each one works once, for a minute, in the browser that asked for it.",
      link: { href: `/_sites/signin?return=${encodeURIComponent(returnTo)}`, label: "Try again" },
    });
  return redirect(origin + returnTo, {
    "set-cookie": setCookie(config, SESSION, session),
  });
});

const signOut = Effect.fnUntraced(function* (arrival: Arrival, token: string | null) {
  const { config, request, origin, site } = arrival;
  yield* Effect.fromResult(requireSameOrigin(request, origin));
  if (site && token) yield* (yield* Sessions).end(site.id, token);
  const response = page({
    status: 200,
    title: "Signed out",
    text: "You are signed out of this site.",
    link: { href: "/", label: "Back to the site" },
  });
  response.headers.set("set-cookie", setCookie(config, SESSION, "", 0));
  return response;
});

const report = Effect.fnUntraced(function* (visit: Visit) {
  const { request, origin, site, user, url } = visit;
  const path = returnPath(url.searchParams.get("path"));
  if (request.method === "GET" || request.method === "HEAD")
    return page({
      status: 200,
      title: "Report this page",
      text: `Tell the admins of the organization behind it what is wrong with ${url.host}${path}`,
      form: { button: "Send report", textarea: { name: "reason", label: "What is wrong?" } },
    });
  if (request.method !== "POST") return methodNotAllowed("GET", "HEAD", "POST");
  yield* Effect.fromResult(requireSameOrigin(request, origin));
  const form = yield* readBody(() => request.text());
  const reason = new URLSearchParams(form).get("reason")?.trim().slice(0, 500);
  if (reason)
    yield* (yield* Sites).unchecked.report(
      site.id,
      user ?? { kind: "visitor", visitorId: newId("reporter") },
      { reason, path },
      yield* addressKey(visit),
    );
  return page({
    status: 200,
    title: "Thank you",
    text: "Your report has been sent.",
    link: { href: "/", label: "Back to the site" },
  });
});
