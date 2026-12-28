/** Everything on `{slug}.{sitesHost}`, `{slug}--draft.{sitesHost}` and domains. Site files are untrusted. */
import { CLIENT_JS } from "@agent-sites/client";
import { atLeast } from "../actors.ts";
import type { Role, Site, UserActor, Version } from "../contracts.ts";
import { newId, newToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import { fileResponse, findFile } from "./files.ts";
import { canOpen } from "./open.ts";
import {
  cookieName,
  failure,
  json,
  limitBody,
  methodNotAllowed,
  notFoundPage,
  page,
  readCookie,
  redirect,
  requireSameOrigin,
  returnPath,
  setCookie,
  siteOrigin,
} from "./respond.ts";
import { handleData, mayReport } from "./site-data.ts";

const SESSION = "site_session";
const SIGN_IN_STATE = "site_signin";
const BODY_BYTES = 5 * 1024 * 1024;

/** One request to a site's address. Identity and role are looked up afresh each time. */
interface Arrival {
  context: Context;
  request: Request;
  url: URL;
  /** The site's own origin, live or draft. */
  origin: string;
  /** The slug or the connected domain that they came to. */
  address: string;
  /** Null where there is no site, which only someone who signed in may be told. */
  site: Site | null;
  draft: boolean;
  user: UserActor | null;
  /** Membership. Null for visitors and for signed-in people who were never added. */
  membership: Role | null;
}

/** An arrival that may see the site. */
export interface Visit extends Arrival {
  site: Site;
}

export async function handleSite(
  context: Context,
  request: Request,
  address: string,
  draft: boolean,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  const api = path === "/_sites/me" || /^\/_sites\/data(\/|$)/.test(path);
  const response = await route(context, request, address, draft).catch((error) =>
    failure(request, error, api),
  );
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
}

async function route(
  context: Context,
  incoming: Request,
  address: string,
  draft: boolean,
): Promise<Response> {
  const { config, services } = context;
  const request = limitBody(incoming, BODY_BYTES);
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

  const site = await services.sites.unchecked.find(address);
  if (!site && address.includes(".")) return notFoundPage();
  const token = readCookie(request, cookieName(config, SESSION));
  const user = site && token ? await services.auth.siteUser(site.id, token) : null;
  const membership = site && user && (await services.sites.unchecked.membership(site.id, user));
  const origin = siteOrigin(config, address, draft);
  const arrival: Arrival = {
    ...{ context, request, url, origin, address, site, draft, user, membership },
  };

  // These work without access: they are how someone gets it, or gives it up.
  switch (url.pathname) {
    case "/_sites/signin":
      return request.method === "GET"
        ? startSignIn(arrival, returnPath(url.searchParams.get("return")))
        : methodNotAllowed("GET");
    case "/_sites/session":
      return request.method === "GET" ? finishSignIn(arrival) : methodNotAllowed("GET");
    case "/_sites/signout":
      return request.method === "POST" ? signOut(arrival, token) : methodNotAllowed("POST");
  }

  const isMember = user !== null && !user.guest;
  if (!site || !canOpen(site, draft, isMember, membership)) return refuse(arrival);
  const visit: Visit = { ...arrival, site };

  if (url.pathname === "/_sites/report" && !draft && site.visibility !== "private")
    return report(visit);

  const number = draft ? site.draftVersion : site.liveVersion;
  if (!number)
    return page({
      status: 404,
      title: draft ? "Nothing here yet" : "Not published yet",
      text: draft
        ? "This site has no files yet."
        : "The people making this site have not published it. Come back later.",
      ...(!draft &&
        atLeast(membership, "editor") && {
          link: { href: siteOrigin(config, site.slug, true), label: "Open the draft" },
        }),
    });
  const version = await services.sites.unchecked.version(site.id, number);

  if (url.pathname === "/_sites/me")
    return reading
      ? json({ signedIn: user !== null, name: user?.name ?? null, role: membership })
      : methodNotAllowed("GET", "HEAD");
  if (/^\/_sites\/data(\/|$)/.test(url.pathname)) return handleData(visit, version.manifest);
  if (/^\/_sites(\/|$)/.test(url.pathname)) return notFoundPage();
  return reading ? serveFile(visit, version) : methodNotAllowed("GET", "HEAD");
}

async function serveFile(visit: Visit, version: Version): Promise<Response> {
  const { request, site, draft, url } = visit;
  const { sites } = visit.context.services;
  const file = findFile(version, url.pathname);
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
    ? await sites.unchecked.approvedHosts(site.id)
    : [];
  const open = !draft && site.visibility === "public";
  return fileResponse(request, file, () => sites.unchecked.readFile(site.id, file.entry), {
    "content-security-policy": contentSecurityPolicy(
      version.manifest.hosts.filter((host) => approved.includes(host)),
    ),
    "cache-control": `${open ? "public" : "private"}, no-cache`,
    // Sibling sites count as "same site", so browsers would send them our cookie. Only a public
    // file may be loaded from elsewhere.
    ...(open && { "cross-origin-resource-policy": "cross-origin", "x-robots-tag": "all" }),
  });
}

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
async function refuse(arrival: Arrival): Promise<Response> {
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
      ? `You are signed in as ${user.email}. Ask the site's owner to add you, or sign in as someone else.`
      : "This site is only open to people it has been shared with.",
    link: { href: `/_sites/signin?return=${encodeURIComponent(path)}`, label: "Sign in" },
  });
}

/**
 * `state` ties the code that comes back to this browser. It is reused while it lasts, so two tabs
 * opened together can both finish.
 */
function startSignIn(arrival: Arrival, returnTo: string): Response {
  const { config } = arrival.context;
  const state = readCookie(arrival.request, cookieName(config, SIGN_IN_STATE)) ?? newToken("state");
  const open = new URL(`${config.appOrigin}/open/${arrival.address}`);
  open.searchParams.set("return", returnTo);
  open.searchParams.set("state", state);
  if (arrival.draft) open.searchParams.set("draft", "1");
  return redirect(open.href, { "set-cookie": setCookie(config, SIGN_IN_STATE, state, 600) });
}

async function finishSignIn(arrival: Arrival): Promise<Response> {
  const { url, site, request, context, origin } = arrival;
  const returnTo = returnPath(url.searchParams.get("return"));
  const expected = readCookie(request, cookieName(context.config, SIGN_IN_STATE));
  const session =
    site && expected && expected === url.searchParams.get("state")
      ? await context.services.auth.redeemSiteCode(site.id, url.searchParams.get("code") ?? "")
      : null;
  if (!session)
    return page({
      status: 400,
      title: "That sign-in link has expired",
      text: "Each one works once, for a minute, in the browser that asked for it.",
      link: { href: `/_sites/signin?return=${encodeURIComponent(returnTo)}`, label: "Try again" },
    });
  return redirect(origin + returnTo, {
    "set-cookie": setCookie(context.config, SESSION, session.token),
  });
}

async function signOut(arrival: Arrival, token: string | null): Promise<Response> {
  const { context, request, origin, site } = arrival;
  requireSameOrigin(request, origin);
  if (site && token) await context.services.auth.endSiteSession(site.id, token);
  const response = await page({
    status: 200,
    title: "Signed out",
    text: "You are signed out of this site.",
    link: { href: "/", label: "Back to the site" },
  });
  response.headers.set("set-cookie", setCookie(context.config, SESSION, "", 0));
  return response;
}

async function report(visit: Visit): Promise<Response> {
  const { context, request, origin, site, user, url } = visit;
  const path = returnPath(url.searchParams.get("path"));
  if (request.method === "GET" || request.method === "HEAD")
    return page({
      status: 200,
      title: "Report this page",
      text: `Tell the people who run this server what is wrong with ${url.host}${path}`,
      form: { button: "Send report", textarea: { name: "reason", label: "What is wrong?" } },
    });
  if (request.method !== "POST") return methodNotAllowed("GET", "HEAD", "POST");
  requireSameOrigin(request, origin);
  const reason = new URLSearchParams(await request.text()).get("reason")?.trim().slice(0, 500);
  if (reason && (await mayReport(visit)))
    await context.services.sites.unchecked.record(
      site.id,
      user ?? { kind: "visitor", visitorId: newId("reporter") },
      "reported",
      { reason, path },
    );
  return page({
    status: 200,
    title: "Thank you",
    text: "Your report has been sent.",
    link: { href: "/", label: "Back to the site" },
  });
}
