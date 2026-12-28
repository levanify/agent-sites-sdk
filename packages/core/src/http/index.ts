/** Every HTTP request enters here. The host name decides: the app, one site, or nothing. */
import { LIMITS } from "@agent-sites/format";
import { handleConsole } from "../console/index.tsx";
import { handleMcp } from "../mcp/index.ts";
import type { Context } from "../platform.ts";
import { handleOpen } from "./open.ts";
import { failure, json, limitBody, methodNotAllowed, notFoundPage } from "./respond.ts";
import { handleSharing } from "./sharing.ts";
import { handleSite } from "./site.ts";

const MB = 1024 * 1024;
/** Most bytes a request body may have. Enforced while reading, whatever Content-Length says. */
const BODY = {
  /** 100 documents of the largest size, or one large file as base64. */
  mcp: 30 * MB,
  other: MB,
};

/** Addresses that answer in JSON whatever happens. Everything else answers people with a page. */
const FOR_PROGRAMS =
  /^\/(mcp|transfer|oauth2\/(token|register|revoke)|\.well-known|sites\/[^/]+\/sharing)(\/|$)/;

export function createApp(context: Context): { fetch(request: Request): Promise<Response> } {
  const { config } = context;
  const appHost = new URL(config.appOrigin).host;
  const siteSuffix = `.${config.sitesHost.toLowerCase()}`;

  return {
    async fetch(request) {
      const { host, pathname } = new URL(request.url);
      // First, for any host: load balancers probe by address and do not know our name.
      if (pathname === "/healthz") return new Response("ok\n");
      if (host !== appHost && host.endsWith(siteSuffix)) {
        const label = host.slice(0, -siteSuffix.length);
        const [, slug, draft] = /^([a-z0-9-]+?)(--draft)?$/.exec(label) ?? [];
        return slug ? handleSite(context, request, slug, draft !== undefined) : notFoundPage();
      }
      if (pathname === "/_sites/domain-check") return checkDomain(context, request);
      if (host !== appHost) {
        // Perhaps a domain that somebody connected to their site.
        return host.includes(".") ? handleSite(context, request, host, false) : notFoundPage();
      }
      const api = FOR_PROGRAMS.test(pathname);
      return handleApp(context, request).catch((error) => failure(request, error, api));
    },
  };
}

/**
 * For a proxy that gets certificates by itself, which must ask first: otherwise anybody could make it
 * request them for any name. Says nothing about sites on their usual address, because that would tell
 * which private ones exist.
 */
async function checkDomain({ services }: Context, request: Request): Promise<Response> {
  const domain = new URL(request.url).searchParams.get("domain") ?? "";
  const known = domain.includes(".") && (await services.sites.unchecked.find(domain));
  return new Response(known ? "yes\n" : "no\n", { status: known ? 200 : 404 });
}

async function handleApp(context: Context, incoming: Request): Promise<Response> {
  const { auth } = context.services;
  const { pathname, searchParams } = new URL(incoming.url);
  const transfer = /^\/transfer\/([^/]+)$/.exec(pathname)?.[1];
  // The console's upload form. Strangers get the small limit, so they cannot make us read archives.
  const carriesArchive =
    transfer !== undefined || (pathname === "/import" && (await auth.currentUser(incoming)));
  const request = limitBody(
    incoming,
    carriesArchive ? LIMITS.archiveBytes : pathname === "/mcp" ? BODY.mcp : BODY.other,
  );

  const handled = await auth.handle(request);
  if (handled) return handled;
  const shared = await handleSharing(context, request);
  if (shared) return shared;
  if (pathname === "/mcp") return handleMcp(context, request);
  if (transfer === "import") return importSite(context, request, searchParams.get("name"));
  if (transfer) return handleTransfer(context, request, transfer);

  const address = /^\/open\/([^/]+)$/.exec(pathname)?.[1];
  if (address)
    return request.method === "GET" || request.method === "POST"
      ? handleOpen(context, request, address)
      : methodNotAllowed("GET", "POST");
  return handleConsole(context, request);
}

const readBytes = async (request: Request) => new Uint8Array(await request.arrayBuffer());

/** The token in the address is the permission: these links are made for `curl`. */
async function handleTransfer(
  { services }: Context,
  request: Request,
  token: string,
): Promise<Response> {
  switch (request.method) {
    case "PUT":
    case "POST": {
      const version = await services.transfer.receiveUpload(token, () => readBytes(request));
      return json({ version: version.number, files: Object.keys(version.files).length });
    }
    case "GET": {
      const response = await services.transfer.sendDownload(token);
      const headers = new Headers(response.headers);
      headers.set("cache-control", "private, no-store");
      headers.set("x-content-type-options", "nosniff");
      return new Response(response.body, { status: response.status, headers });
    }
    default:
      return methodNotAllowed("GET", "PUT", "POST");
  }
}

async function importSite(
  { services }: Context,
  request: Request,
  name: string | null,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const agent = await services.auth.currentAgent(request);
  if (!agent) return services.auth.challenge();
  const archive = await readBytes(request);
  return json(await services.transfer.importSite(agent, archive, name ? { name } : {}), 201);
}
