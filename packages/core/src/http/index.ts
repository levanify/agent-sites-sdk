/** Every HTTP request enters here. The host name decides: the app, one site, or nothing. */
import { type Outcome, traceOf } from "@agent-access/client/effect";
import { LIMITS } from "@agent-sites/format";
import { Clock, Effect, Exit, Option } from "effect";
import { asAgent, asUser } from "../actors.ts";
import { handleConsole } from "../console/index.tsx";
import { ROLES, Sites, Transfer } from "../contracts.ts";
import { refuse } from "../errors.ts";
import { handleMcp, outcomeOf } from "../mcp/index.ts";
import { People } from "../people.ts";
import { Settings } from "../ports.ts";
import { consoleUrl } from "../sites/access.ts";
import { handleOpen } from "./open.ts";
import { notFoundPage } from "./page.tsx";
import { answered, bytesOf, json, limitBody, methodNotAllowed } from "./respond.ts";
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

export const handle = Effect.fnUntraced(function* (request: Request) {
  const { appOrigin, sitesHost } = yield* Settings;
  const appHost = new URL(appOrigin).host;
  const siteSuffix = `.${sitesHost.toLowerCase()}`;
  const { host, pathname } = new URL(request.url);
  // First, for any host: load balancers probe by address and do not know our name.
  if (pathname === "/healthz") return new Response("ok\n");
  if (host !== appHost && host.endsWith(siteSuffix)) {
    const label = host.slice(0, -siteSuffix.length);
    const [, slug, draft] = /^([a-z0-9-]+?)(--draft)?$/.exec(label) ?? [];
    return slug ? yield* handleSite(request, slug, draft !== undefined) : notFoundPage();
  }
  if (host !== appHost) return notFoundPage();
  return yield* answered(handleApp(request), request, FOR_PROGRAMS.test(pathname));
});

const handleApp = Effect.fn("http.app")(function* (incoming: Request) {
  const people = yield* People;
  const { pathname, searchParams } = new URL(incoming.url);
  const transfer = /^\/transfer\/([^/]+)$/.exec(pathname)?.[1];
  // The console's upload form. Strangers get the small limit, so they cannot make us read archives.
  const carriesArchive =
    transfer !== undefined || (pathname === "/import" && (yield* people.who(incoming)) !== null);
  const request = yield* Effect.fromResult(
    limitBody(
      incoming,
      carriesArchive ? LIMITS.archiveBytes : pathname === "/mcp" ? BODY.mcp : BODY.other,
    ),
  );

  const handled = yield* people.handle(request);
  if (handled) return handled;
  if (pathname === "/mcp") return yield* handleMcp(request);
  if (transfer === "import") return yield* importSite(request, searchParams.get("name"));
  if (transfer) return yield* handleTransfer(request, transfer);

  const siteId = /^\/open\/([^/]+)$/.exec(pathname)?.[1];
  if (siteId)
    return request.method === "GET" || request.method === "POST"
      ? yield* handleOpen(request, siteId)
      : methodNotAllowed("GET", "POST");
  const shared = /^\/sites\/([^/]+)\/sharing$/.exec(pathname)?.[1];
  if (shared)
    return ["GET", "POST", "DELETE"].includes(request.method)
      ? yield* handleSharing(request, shared)
      : methodNotAllowed("GET", "POST", "DELETE");
  return yield* handleConsole(request);
});

/** The token in the address is the permission: these links are made for `curl`. */
const handleTransfer = Effect.fn("http.transfer")(function* (request: Request, token: string) {
  const transfer = yield* Transfer;
  switch (request.method) {
    case "PUT":
    case "POST": {
      const version = yield* transfer.receiveUpload(token, bytesOf(request));
      return json({ version: version.number, files: Object.keys(version.files).length });
    }
    case "GET": {
      const response = yield* transfer.sendDownload(token);
      const headers = new Headers(response.headers);
      headers.set("cache-control", "private, no-store");
      headers.set("x-content-type-options", "nosniff");
      return new Response(response.body, { status: response.status, headers });
    }
    default:
      return methodNotAllowed("GET", "PUT", "POST");
  }
});

/** What the share dialog of the console talks to. */
const handleSharing = Effect.fn("http.sharing")(function* (request: Request, siteId: string) {
  const people = yield* People;
  const sites = yield* Sites;
  const identity = yield* people.who(request);
  if (!identity) return yield* refuse("unauthorized", "Reload the page to sign in.");
  const user = asUser(identity);
  const site = yield* sites.get(user, siteId);
  if (!site.organization)
    return yield* refuse("forbidden", "This site is yours alone, so it cannot be shared.");
  return yield* people.sharing(request, identity, {
    name: site.name,
    url: consoleUrl(yield* Settings, site.id),
    organization: site.organization,
    roles: site.role === "owner" ? ROLES : [],
    list: Effect.succeed(site.shares),
    // The service itself checks again, in the batch of the change.
    put: (share) => sites.share(user, site.id, share),
    remove: (principal) => sites.unshare(user, site.id, principal),
  });
});

const importSite = Effect.fn("http.import")(function* (request: Request, name: string | null) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const people = yield* People;
  const agent = yield* people.agent(request);
  const start = yield* Clock.currentTimeNanos;
  const exit = yield* Effect.exit(
    Effect.gen(function* () {
      const archive = yield* bytesOf(request);
      return yield* (yield* Transfer).importSite(asAgent(agent), archive, name ? { name } : {});
    }),
  );
  const outcome: Outcome = Exit.match(exit, {
    onSuccess: () => "ok" as const,
    onFailure: () =>
      outcomeOf(
        Option.match(Exit.findErrorOption(exit), {
          onNone: () => 500,
          onSome: ({ status }) => status,
        }),
      ),
  });
  yield* people.record(agent, {
    ...{ action: "import_site", outcome, trace: traceOf(request) },
    item: Exit.isSuccess(exit) ? exit.value.id : undefined,
    ms: Number((yield* Clock.currentTimeNanos) - start) / 1e6,
  });
  return json(yield* exit, 201);
});
