/**
 * Sign-in, the OAuth 2.1 server for `/mcp`, API keys, and sessions on sites.
 *
 * Signing out of the console ends the console session only. Sites already opened stay signed in for
 * up to 7 days, and agents stay connected until their connection is removed. Deleting a user ends
 * all of it, because every lookup joins the user.
 */
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { attribute } from "../actors.ts";
import { type AuthService, OAUTH_SCOPES, SCOPES, type UserActor } from "../contracts.ts";
import { first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import { leaveEverySite } from "../sites/members.ts";
import { createAccounts, expiredRows } from "./accounts.ts";
import { readRegistration } from "./clients.ts";
import { clientLabel, createConnections } from "./connections.ts";
import { consentPage, linkPage, messagePage, signInPage } from "./pages.tsx";
import { readForm, readText, redirect, returnUrl } from "./request.ts";
import { type AuthServer, authSecret, createServer, mcpResource } from "./server.ts";

/** Where the console shows an invite. The rest of the path is its token. */
const INVITES = /^\/invites\//;

const METHODS = ["GET", "POST"] as const;
type Handler = (request: Request, url: URL) => Promise<Response>;

/** For MCP clients that run in a web page. Only on routes that ignore cookies, so any origin may ask. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

const ERRORS: Record<string, string> = {
  invalid_client:
    "This server does not know that app. Remove the connection in the app and add it again.",
  invalid_redirect:
    "The app asked to be answered at an address it did not register, so we stopped.",
  access_denied: "Sign-in was cancelled.",
  email_not_verified:
    "Your organization's sign-in did not confirm that your email address is yours. Ask its administrator to send the email_verified claim (for Entra ID: xms_edov).",
  domain_not_allowed: "Addresses from your organization cannot sign in to this server.",
  account_not_linked:
    "Your address has an account here that was never confirmed. Ask the server's owner for a sign-in link, open it, and then try again.",
};

export function createAuth(context: Context): AuthService {
  const { ports, config } = context;
  const { appOrigin, oidc } = config;
  const resource = mcpResource(config);
  const accounts = createAccounts(ports);
  const connections = createConnections(ports, resource);
  const oidcButton = oidc ? { label: oidc.label ?? "your organization" } : null;

  const secret = () => authSecret(config);
  /**
   * Started on first use. Only a finished one is shared: on Workers a request cannot wait for work
   * that another request began, so requests that arrive before that each start their own.
   */
  const lazy = (provider?: typeof oidc) => {
    let ready: AuthServer | undefined;
    return async () => {
      if (ready) return ready;
      const server = createServer(ports, config, await secret(), provider);
      await server.$context;
      ready = server;
      return server;
    };
  };
  const server = lazy();
  const serverWithOidc = lazy(oidc);

  /** Tidying is optional: if it fails, the next sign-in or token does it. */
  const tidy = () => ports.defer(ports.control.batch(expiredRows(ports.now())).catch(() => {}));

  async function currentUser(request: Request): Promise<UserActor | null> {
    if (!request.headers.has("cookie")) return null;
    const found = await (await server()).api.getSession({ headers: request.headers });
    return (
      found && {
        kind: "user",
        userId: found.user.id,
        name: found.user.name,
        email: found.user.email,
        guest: !found.user.emailVerified,
      }
    );
  }

  async function startSession(request: Request, userId: string, returnTo: string | null) {
    const { headers } = await (await server()).api.startSession({
      body: { userId },
      headers: request.headers,
      returnHeaders: true,
    });
    tidy();
    return redirect(returnUrl(returnTo, appOrigin), headers);
  }

  const showSignIn = async (returnTo: string | null, problem?: string, status?: number) =>
    signInPage({
      returnTo: returnUrl(returnTo, appOrigin).slice(appOrigin.length),
      firstUse: !(await accounts.hasAdmin()),
      oidc: oidcButton,
      problem,
      status,
    });

  const askToSignIn = (url: URL) =>
    redirect(`${appOrigin}/signin?return=${encodeURIComponent(url.pathname + url.search)}`);

  const ownerSignIn: Handler = async (request) => {
    const form = await readForm(request, appOrigin);
    const returnTo = form.get("return");
    // Counted before looking at the key, so that many guesses at once do not slip through.
    if (await accounts.tooMany("owner-key", request, { each: 10, minutes: 15 }))
      return showSignIn(returnTo, "Too many tries. Wait 15 minutes, then try again.", 429);
    if (!config.ownerKey || !(await sameText(form.get("key") ?? "", config.ownerKey)))
      return showSignIn(returnTo, "That is not the owner key.", 403);
    const person = { name: form.get("name") ?? "", email: form.get("email") ?? "" };
    return startSession(request, await accounts.adminId(person), returnTo);
  };

  const oidcSignIn: Handler = async (_, url) => {
    const { headers, response } = await (await serverWithOidc()).api.signInSocial({
      body: { provider: "oidc", callbackURL: returnUrl(url.searchParams.get("return"), appOrigin) },
      returnHeaders: true,
    });
    if (!response.url) throw new SiteError("upstream", "The sign-in provider did not answer.");
    return redirect(response.url, headers);
  };

  const linkToken = (url: URL) => url.pathname.slice("/signin/link/".length);
  const deadLink = () =>
    messagePage(
      404,
      "This link no longer works",
      "Sign-in links work once, for 7 days. Ask the person who sent it for a new one.",
    );
  /** Null also when it came from an invite that was withdrawn, replaced or used meanwhile. */
  const findLink = async (url: URL) => {
    const link = await accounts.peekLink(linkToken(url));
    if (!link || link.from_admin) return link;
    const invite = await context.services.sites.invitation(link.return_to.replace(INVITES, ""));
    return invite?.email === link.email ? link : null;
  };
  const showLink: Handler = async (_, url) => {
    const link = await findLink(url);
    return link ? linkPage(link) : deadLink();
  };
  const useLink: Handler = async (request, url) => {
    await readForm(request, appOrigin);
    if (!(await findLink(url))) return deadLink();
    const used = await accounts.useLink(linkToken(url), !oidc);
    if (!used) return deadLink();
    if (used.userId) return startSession(request, used.userId, used.returnTo);
    const signIn = `${appOrigin}/signin?return=${encodeURIComponent(used.returnTo)}`;
    return redirect(signIn);
  };

  const signOut: Handler = async (request) => {
    await readForm(request, appOrigin);
    const { headers } = await (await server()).api.signOut({
      headers: request.headers,
      returnHeaders: true,
    });
    return redirect(`${appOrigin}/signin`, headers);
  };

  const authorize: Handler = async (request, url) => {
    if (!(await currentUser(request))) return askToSignIn(url);
    const query = new URLSearchParams(url.search);
    // Without this a client that forgot to ask would be cut off after an hour. The person can
    // still say no: it is one of the checkboxes.
    const scopes = query.get("scope")?.split(" ").filter(Boolean) ?? OAUTH_SCOPES;
    query.set("scope", [...new Set([...scopes, "offline_access"])].join(" "));
    if (!query.has("resource")) query.set("resource", resource);
    // Always ask, even a client allowed before: any program can use the public id of another one
    // that is answered on this computer. These are not the client's to choose, then.
    query.set("prompt", "consent");
    query.delete("max_age");
    const headers = new Headers(request.headers);
    headers.set("accept", "text/html");
    return (await server()).handler(
      new Request(`${appOrigin}/oauth2/authorize?${query}`, { headers }),
    );
  };

  const showConsent: Handler = async (request, url) => {
    const user = await currentUser(request);
    if (!user) return askToSignIn(url);
    // better-auth sent the person here with everything it checked, and signed it.
    const query = url.searchParams;
    if (!(await verifyOAuthQueryParams(url.search.slice(1), await secret())))
      return messagePage(400, "This page has expired", "Go back to the app and connect again.");
    const client = await first<{
      client_id: string;
      name: string | null;
      discovery: string | null;
    }>(
      ports.control,
      sql`SELECT client_id, name, client_discovery_id AS discovery FROM auth_oauth_client
          WHERE client_id = ${query.get("client_id")}`,
    );
    if (!client) return messagePage(400, "This page has expired", ERRORS.invalid_client as string);
    return consentPage({
      user,
      clientName: clientLabel(client.name),
      verifiedHost: client.discovery ? new URL(client.client_id).host : null,
      redirectUri: new URL(query.get("redirect_uri") as string),
      scopes: OAUTH_SCOPES.filter((scope) => query.get("scope")?.split(" ").includes(scope)),
      request: url.search.slice(1),
    });
  };

  const answerConsent: Handler = async (request) => {
    const form = await readForm(request, appOrigin);
    const user = await currentUser(request);
    const query = form.get("request") ?? "";
    const clientId = new URLSearchParams(query).get("client_id");
    if (!user || !clientId || !(await verifyOAuthQueryParams(query, await secret())))
      return messagePage(400, "This page has expired", "Go back to the app and connect again.");
    const accept = form.get("answer") === "allow";
    const scopes = form.getAll("scope");
    if (accept && !scopes.some((scope) => scope !== "offline_access"))
      return messagePage(
        400,
        "Nothing was allowed",
        "Go back and leave at least one of read, write and publish checked, or cancel.",
      );
    if (accept) await connections.forgetEarlier(user.userId, clientId);
    const { url } = await (await server()).api.oauth2Consent({
      body: {
        accept,
        scope: accept ? scopes.join(" ") : undefined,
        oauth_query: query,
      },
      headers: request.headers,
    });
    return redirect(url);
  };

  /** For programs, which bring no cookie: the token, registration and revocation endpoints. */
  const forward: Handler = async (request, url) => {
    const registering = url.pathname === "/oauth2/register";
    if (
      registering &&
      (await accounts.tooMany("register", request, { each: 100, all: 1000, minutes: 60 }))
    )
      return Response.json(
        {
          error: "temporarily_unavailable",
          error_description: "Too many registrations. Try later.",
        },
        { status: 429, headers: { "Retry-After": "3600" } },
      );
    const headers = new Headers(request.headers);
    headers.delete("cookie");
    const body = registering ? await readRegistration(request) : await readText(request);
    const response = await (await server()).handler(
      new Request(`${appOrigin}${url.pathname}`, { method: "POST", headers, body }),
    );
    if (response.ok) tidy();
    return response;
  };

  const serverMetadata: Handler = async () => {
    const all = await (await server()).api.getOAuthServerConfig();
    // Leave out what better-auth could do but we do not serve.
    const metadata = Object.fromEntries(
      Object.entries(all).filter(([name]) => !/^(introspection|backchannel|dpop)_/.test(name)),
    );
    return Response.json(metadata, { headers: { "Cache-Control": "public, max-age=3600" } });
  };
  const resourceMetadata: Handler = async () =>
    Response.json(
      {
        resource,
        resource_name: "Agent Sites",
        authorization_servers: [appOrigin],
        scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
      },
      { headers: { "Cache-Control": "public, max-age=3600" } },
    );

  const showError: Handler = async (_, url) =>
    messagePage(
      400,
      "That did not work",
      // Only our own words: the address could have been written by anyone.
      ERRORS[url.searchParams.get("error") ?? ""] ?? "Go back to where you started and try again.",
    );

  const routes: Record<string, { GET?: Handler; POST?: Handler; cors?: true }> = {
    "/signin": {
      GET: async (request, url) => {
        const returnTo = url.searchParams.get("return");
        return (await currentUser(request))
          ? redirect(returnUrl(returnTo, appOrigin))
          : showSignIn(returnTo);
      },
      POST: ownerSignIn,
    },
    "/signin/error": { GET: showError },
    "/signout": { POST: signOut },
    ...(oidc && {
      "/signin/oidc": { GET: oidcSignIn },
      "/callback/oidc": {
        GET: async (request, url) =>
          (await serverWithOidc()).handler(
            new Request(`${appOrigin}${url.pathname}${url.search}`, { headers: request.headers }),
          ),
      },
    }),
    "/oauth2/authorize": { GET: authorize },
    "/oauth2/consent": { GET: showConsent, POST: answerConsent },
    "/oauth2/token": { POST: forward, cors: true },
    "/oauth2/register": { POST: forward, cors: true },
    "/oauth2/revoke": { POST: forward, cors: true },
    "/.well-known/oauth-authorization-server": { GET: serverMetadata, cors: true },
    // Not OpenID Connect. RFC 8414 lets OAuth servers use this path for clients that only look here.
    "/.well-known/openid-configuration": { GET: serverMetadata, cors: true },
    "/.well-known/oauth-protected-resource": { GET: resourceMetadata, cors: true },
    "/.well-known/oauth-protected-resource/mcp": { GET: resourceMetadata, cors: true },
  };
  const linkRoute: (typeof routes)[string] = { GET: showLink, POST: useLink };

  async function answer(route: (typeof routes)[string], request: Request, url: URL) {
    if (route.cors && request.method === "OPTIONS") return new Response(null, { status: 204 });
    const handler = METHODS.includes(request.method as "GET") && route[request.method as "GET"];
    if (!handler)
      return new Response(null, {
        status: 405,
        headers: { Allow: METHODS.filter((method) => route[method]).join(", ") },
      });
    try {
      return await handler(request, url);
    } catch (error) {
      const { status, message } = expected(error);
      if (route.cors) {
        const refused =
          url.pathname === "/oauth2/register" ? "invalid_client_metadata" : "invalid_request";
        return Response.json(
          { error: status < 500 ? refused : "server_error", error_description: message },
          { status },
        );
      }
      return messagePage(status, "That did not work", message);
    }
  }

  return {
    async handle(request) {
      const url = new URL(request.url);
      const route = url.pathname.startsWith("/signin/link/") ? linkRoute : routes[url.pathname];
      if (!route) return null;
      const response = await answer(route, request, url);
      if (route.cors)
        for (const [name, value] of Object.entries(CORS)) response.headers.set(name, value);
      return response;
    },
    currentUser,
    currentAgent: connections.agent,
    challenge: () =>
      Response.json(
        { error: "invalid_token", error_description: "Connect to this server to continue." },
        {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer resource_metadata="${appOrigin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(" ")}"`,
            "Cache-Control": "no-store",
          },
        },
      ),

    user: accounts.user,
    findUserByEmail: accounts.findByEmail,
    async listUsers(actor) {
      await requireAdmin(actor);
      return accounts.list();
    },
    async removeUser(actor, userId) {
      await requireAdmin(actor);
      if (userId === actor.userId)
        throw new SiteError("forbidden", "You run this server, so you cannot remove yourself.");
      const user = await accounts.user(userId);
      if (!user)
        throw new SiteError("not_found", "That person is no longer here. Reload the list.");
      const by = attribute(actor, "owner");
      await accounts.remove(
        user,
        leaveEverySite(user, actor.userId, ports.now().toISOString(), by),
      );
    },
    async currentActor(actor) {
      const person = await accounts.actor(actor.userId);
      if (!person || actor.kind === "user") return person;
      const connection = (await connections.list(person)).find(({ id }) => id === actor.clientId);
      if (!connection) return null;
      const scopes = actor.scopes.filter((scope) => connection.scopes.includes(scope));
      return { ...actor, ...person, kind: "agent", scopes };
    },
    async createSignInLink(actor, input) {
      await requireAdmin(actor);
      return { url: `${appOrigin}/signin/link/${await accounts.createAdminLink(input)}` };
    },
    async signInLinkFor(email, returnTo) {
      const token = oidc ? null : await accounts.createInviteLink(email, returnTo);
      return token && `${appOrigin}/signin/link/${token}`;
    },
    connections: connections.list,
    createApiKey: connections.createKey,
    revoke: connections.revoke,

    createSiteCode: accounts.createSiteCode,
    redeemSiteCode: accounts.redeemSiteCode,
    siteUser: accounts.siteUser,
    endSiteSession: accounts.endSiteSession,
  };

  async function requireAdmin(actor: UserActor) {
    if (!(await accounts.user(actor.userId))?.isAdmin)
      throw new SiteError("forbidden", "Only the server's owner can do this.");
  }
}

/** Compares hashes byte by byte to the end, so the time taken says nothing about the key. */
async function sameText(given: string, wanted: string): Promise<boolean> {
  const [a, b] = await Promise.all([hashToken(given), hashToken(wanted)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** Turns an error into something to show, or throws it on if it is a bug. */
function expected(error: unknown): { status: number; message: string } {
  if (error instanceof SiteError) return error;
  // better-auth's own, for example when the consent page was open too long.
  const status = (error as { statusCode?: unknown })?.statusCode;
  if (typeof status === "number" && status < 500)
    return { status, message: "Go back to where you started and try again." };
  throw error;
}
