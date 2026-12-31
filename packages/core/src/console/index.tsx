/** The web console: every page on the app origin that is not sign-in, MCP or a transfer. */
import { Effect } from "effect";
import { asUser } from "../actors.ts";
import { refuse, type SiteError } from "../errors.ts";
import { readBody, requireSameOrigin } from "../http/respond.ts";
import { People } from "../people.ts";
import { Settings } from "../ports.ts";
import { now } from "../time.ts";
import { SHARE_JS } from "./generated/share.ts";
import { errorPage, type PageUser, SHARE_SCRIPT } from "./layout.tsx";
import { connectPage } from "./pages/connect.tsx";
import { dataPage } from "./pages/data.tsx";
import { doorPage, importPage, reportsPage, trashPage } from "./pages/other.tsx";
import type { PageHandler } from "./pages/shared.tsx";
import { sitePage } from "./pages/site.tsx";
import { sitesPage } from "./pages/sites.tsx";

const FIXED: Record<string, PageHandler> = {
  "/": sitesPage,
  "/connect": connectPage,
  "/reports": reportsPage,
  "/trash": trashPage,
  "/import": importPage,
};

function route(path: string): PageHandler | null {
  if (Object.hasOwn(FIXED, path)) return FIXED[path] as PageHandler;
  const [, id, collection] = /^\/sites\/([a-z0-9_-]+)(?:\/data\/([a-z0-9_-]+))?$/.exec(path) ?? [];
  if (!id) return null;
  return collection ? dataPage(id, collection) : sitePage(id);
}

/** Every form posts to the address of the page it is on, so going back there is always right. */
export const handleConsole = Effect.fn("console")(function* (request: Request) {
  const config = yield* Settings;
  const people = yield* People;
  const url = new URL(request.url);
  const path = url.pathname;
  const posted = request.method === "POST";
  if (!posted && request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed.\n", { status: 405, headers: { Allow: "GET, POST" } });

  if (path === SHARE_SCRIPT)
    return new Response(SHARE_JS, {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" },
    });

  let viewer: PageUser | null = null;
  const work = Effect.gen(function* () {
    if (posted) yield* Effect.fromResult(requireSameOrigin(request, config.appOrigin));
    const identity = yield* people.who(request);
    // Not sent on to sign in from the start page: right after signing out that would undo it.
    if (!identity) return path === "/" && !posted ? doorPage() : people.ask(request);
    const user = asUser(identity);
    const { name, email } = identity.person;
    viewer = { name, email, isAdmin: identity.organizations.some(({ role }) => role === "admin") };
    const page = route(path);
    if (!page) return yield* refuse("not_found", "There is no page at this address.");
    const visit = { config, people, now: yield* now, url, user, viewer };
    return yield* page(visit, posted ? yield* readForm(request) : null);
  });
  const back = posted ? { href: path, label: "Go back" } : { href: "/", label: "All sites" };
  return yield* Effect.catch(work, (error: SiteError) =>
    Effect.sync(() => errorPage(error, viewer, back)),
  );
});

const readForm = (request: Request) =>
  readBody(() => request.formData()).pipe(
    // A body that is too large is no defect, and says so itself.
    Effect.catchDefect(() =>
      refuse("invalid", "This form arrived damaged. Go back and send it again."),
    ),
  );
