/** The web console: every page on the app origin that is not sign-in, MCP or a transfer. */
import { SiteError } from "../errors.ts";
import { requireSameOrigin } from "../http/respond.ts";
import type { Context } from "../platform.ts";
import { errorPage, type PageUser } from "./layout.tsx";
import { connectPage } from "./pages/connect.tsx";
import { dataPage } from "./pages/data.tsx";
import { importPage, invitePage, reportsPage, trashPage } from "./pages/other.tsx";
import { administeredPage, peoplePage } from "./pages/people.tsx";
import { type PageHandler, redirect, signIn } from "./pages/shared.tsx";
import { sitePage } from "./pages/site.tsx";
import { sitesPage } from "./pages/sites.tsx";

const FIXED: Record<string, PageHandler> = {
  "/": sitesPage,
  "/connect": connectPage,
  "/people": peoplePage,
  "/all": administeredPage,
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
  const { services, config, ports, access } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  const posted = request.method === "POST";
  if (!posted && request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed.\n", { status: 405, headers: { Allow: "GET, POST" } });

  let viewer: PageUser | null = null;
  try {
    if (posted) requireSameOrigin(request, config.appOrigin);
    const user = await services.auth.currentUser(request);
    if (user)
      viewer = {
        ...user,
        isAdmin: (await services.auth.user(user.userId))?.isAdmin,
        accessUrl: access?.settings.url,
      };

    const token = /^\/invites\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
    if (token)
      return await invitePage(
        context,
        token,
        user,
        viewer,
        posted ? await readForm(request) : null,
      );

    if (!user || !viewer) return redirect(signIn(posted ? path : path + url.search));
    const page = route(path);
    if (!page) throw new SiteError("not_found", "There is no page at this address.");
    return await page(
      { services, config, now: ports.now(), url, user, viewer },
      posted ? await readForm(request) : null,
    );
  } catch (error) {
    if (!(error instanceof SiteError)) throw error;
    return errorPage(
      error,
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
