/** The share dialog of Agent Access: its script, and what it asks about a site. */
import { answerSharing } from "@agent-access/client";
import { SHARE_JS } from "../console/share-element.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";

export const SHARE_SCRIPT = "/share.js";

/** Null when the request is for something else, or this server has its own accounts. */
export async function handleSharing(
  { access, services }: Context,
  request: Request,
): Promise<Response | null> {
  if (!access) return null;
  const { pathname } = new URL(request.url);
  if (pathname === SHARE_SCRIPT)
    return new Response(SHARE_JS, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      },
    });
  const id = /^\/sites\/([^/]+)\/sharing$/.exec(pathname)?.[1];
  if (!id) return null;
  const user = await services.auth.currentUser(request);
  if (!user?.identity) throw new SiteError("unauthorized", "Reload the page to sign in again.");
  return answerSharing(access, request, user.identity, await services.sites.sharing(user, id));
}
