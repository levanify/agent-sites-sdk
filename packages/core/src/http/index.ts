/** Every HTTP request enters here. The host name decides: the app, one site, or nothing. */
import { answerSharing, type Done, traceOf } from "@agent-access/client";
import { LIMITS } from "@agent-sites/format";
import { asAgent, asUser } from "../actors.ts";
import { handleConsole } from "../console/index.tsx";
import { ROLES } from "../contracts.ts";
import { outcomeOf, SiteError } from "../errors.ts";
import { handleMcp } from "../mcp/index.ts";
import type { Context } from "../platform.ts";
import { consoleUrl } from "../sites/access.ts";
import { handleOpen } from "./open.ts";
import { failure, json, limitBody, methodNotAllowed, notFoundPage } from "./respond.ts";
import { handleSite } from "./site.ts";

const MB = 1024 * 1024;
/** Most bytes a request body may have. Enforced while reading, whatever Content-Length says. */
const BODY = {
  /** 100 documents of the largest size, or one large file as base64. */
  mcp: 30 * MB,
  other: MB,
};

/** Addresses that answer in JSON whatever happens. Everything else answers people with a page. */
const FOR_PROGRAMS = /^\/(mcp|transfer|\.well-known)(\/|$)|^\/sites\/[^/]+\/sharing$/;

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
      if (host !== appHost) return notFoundPage();
      const api = FOR_PROGRAMS.test(pathname);
      return handleApp(context, request).catch((error) => failure(request, error, api));
    },
  };
}

async function handleApp(context: Context, incoming: Request): Promise<Response> {
  const { people } = context;
  const { pathname, searchParams } = new URL(incoming.url);
  const transfer = /^\/transfer\/([^/]+)$/.exec(pathname)?.[1];
  // The console's upload form. Strangers get the small limit, so they cannot make us read archives.
  const carriesArchive =
    transfer !== undefined || (pathname === "/import" && (await people.who(incoming)));
  const request = limitBody(
    incoming,
    carriesArchive ? LIMITS.archiveBytes : pathname === "/mcp" ? BODY.mcp : BODY.other,
  );

  const handled = await people.handle(request);
  if (handled) return handled;
  if (pathname === "/mcp") return handleMcp(context, request);
  if (transfer === "import") return importSite(context, request, searchParams.get("name"));
  if (transfer) return handleTransfer(context, request, transfer);

  const siteId = /^\/open\/([^/]+)$/.exec(pathname)?.[1];
  if (siteId)
    return request.method === "GET" || request.method === "POST"
      ? handleOpen(context, request, siteId)
      : methodNotAllowed("GET", "POST");
  const shared = /^\/sites\/([^/]+)\/sharing$/.exec(pathname)?.[1];
  if (shared)
    return ["GET", "POST", "DELETE"].includes(request.method)
      ? handleSharing(context, request, shared)
      : methodNotAllowed("GET", "POST", "DELETE");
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

/** What the share dialog of the console talks to. */
async function handleSharing(
  { config, people, services }: Context,
  request: Request,
  siteId: string,
): Promise<Response> {
  const identity = await people.who(request);
  if (!identity) throw new SiteError("unauthorized", "Reload the page to sign in.");
  const user = asUser(identity);
  const site = await services.sites.get(user, siteId);
  if (!site.organization)
    throw new SiteError("forbidden", "This site is yours alone, so it cannot be shared.");
  return answerSharing(people, request, identity, {
    name: site.name,
    url: consoleUrl(config, site.id),
    organization: site.organization,
    roles: site.role === "owner" ? ROLES : [],
    list: async () => site.shares,
    put: (share) => services.sites.share(user, site.id, share),
    remove: (principal) => services.sites.unshare(user, site.id, principal),
  });
}

async function importSite(
  { people, services }: Context,
  request: Request,
  name: string | null,
): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const agent = await people.agent(request);
  if (agent instanceof Response) return agent;
  const start = performance.now();
  const report = (outcome: Done["outcome"], item?: string) =>
    people.record(agent, {
      ...{ action: "import_site", outcome, item, trace: traceOf(request) },
      ms: performance.now() - start,
    });
  try {
    const archive = await readBytes(request);
    const site = await services.transfer.importSite(asAgent(agent), archive, name ? { name } : {});
    report("ok", site.id);
    return json(site, 201);
  } catch (error) {
    report(outcomeOf(error, false));
    throw error;
  }
}
