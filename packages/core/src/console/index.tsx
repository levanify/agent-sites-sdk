/** The web console: every page on the app origin that is not sign-in, MCP or a transfer. */
import { asUser } from "../actors.ts";
import { expected, SiteError } from "../errors.ts";
import { requireSameOrigin } from "../http/respond.ts";
import type { Context } from "../platform.ts";
import { errorPage, type PageUser, SHARE_SCRIPT } from "./layout.tsx";
import { connectPage } from "./pages/connect.tsx";
import { dataPage } from "./pages/data.tsx";
import { doorPage, importPage, reportsPage, trashPage } from "./pages/other.tsx";
import type { PageHandler } from "./pages/shared.tsx";
import { sitePage } from "./pages/site.tsx";
import { sitesPage } from "./pages/sites.tsx";
import { SHARE_JS } from "./share.generated.ts";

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
export async function handleConsole(context: Context, request: Request): Promise<Response> {
  const { services, config, people, ports } = context;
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
  try {
    if (posted) requireSameOrigin(request, config.appOrigin);
    const identity = await people.who(request);
    // Not sent on to sign in from the start page: right after signing out that would undo it.
    if (!identity) return path === "/" && !posted ? await doorPage() : people.ask(request);
    const user = asUser(identity);
    const { name, email } = identity.person;
    viewer = { name, email, isAdmin: identity.organizations.some(({ role }) => role === "admin") };
    const page = route(path);
    if (!page) throw new SiteError("not_found", "There is no page at this address.");
    return await page(
      { services, config, people, now: ports.now(), url, user, viewer },
      posted ? await readForm(request) : null,
    );
  } catch (error) {
    const known = expected(error);
    if (!known) throw error;
    return errorPage(
      known,
      viewer,
      posted ? { href: path, label: "Go back" } : { href: "/", label: "All sites" },
    );
  }
}

async function readForm(request: Request): Promise<FormData> {
  try {
    return await request.formData();
  } catch (error) {
    if (error instanceof SiteError) throw error;
    throw new SiteError("invalid", "This form arrived damaged. Go back and send it again.");
  }
}
