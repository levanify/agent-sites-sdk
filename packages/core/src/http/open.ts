/** `{app}/open/{id, slug or domain}`: hands a console sign-in to a site, which cannot see the console's cookie. */

import { atLeast, isOpenTo } from "../actors.ts";
import type { Role, Site } from "../contracts.ts";
import type { Context } from "../platform.ts";
import { page, redirect, requireSameOrigin, returnPath, siteOrigin } from "./respond.ts";

/** Who may open a site. `belongsHere`: a member of this server. `role`: what they were given on the site. */
export function canOpen(
  site: Site,
  draft: boolean,
  belongsHere: boolean,
  role: Role | null,
): boolean {
  if (draft) return atLeast(role, "editor");
  return role !== null || isOpenTo(site.visibility, belongsHere);
}

export async function handleOpen(
  { config, services }: Context,
  request: Request,
  address: string,
): Promise<Response> {
  const url = new URL(request.url);
  const user = await services.auth.currentUser(request);
  if (!user)
    return redirect(
      `${config.appOrigin}/signin?return=${encodeURIComponent(url.pathname + url.search)}`,
    );

  const site = await services.sites.unchecked.find(address);
  const role = site && (await services.sites.unchecked.membership(site.id, user));
  const draft = url.searchParams.get("draft") === "1";
  if (!site || !canOpen(site, draft, !user.guest, role))
    return page({
      status: 404,
      title: "You cannot open this site",
      text: `It does not exist, or it has not been shared with you. You are signed in as ${user.email}. If someone sent you the link, ask them to add you.`,
    });

  // Back to the address they came from.
  const domain = !draft && address.includes(".");
  const origin = siteOrigin(config, domain ? address : site.slug, draft);
  const returnTo = encodeURIComponent(returnPath(url.searchParams.get("return")));
  const state = url.searchParams.get("state");
  // The site must start the exchange, so that nobody can sign you in as themselves with a link.
  if (!state) return redirect(`${origin}/_sites/signin?return=${returnTo}`);

  // Any public page can send its visitors here. Ask before telling a stranger's page who they are.
  if (request.method === "POST") requireSameOrigin(request, new URL(config.appOrigin).origin);
  else if (site.visibility === "public" && !role)
    return page({
      status: 200,
      title: `Continue to ${site.name}?`,
      text: `This signs you in at ${new URL(origin).host}. The site will be able to see your name, ${user.name}.`,
      form: { button: "Continue" },
      formTarget: origin,
    });

  const code = await services.auth.createSiteCode(user.userId, site.id);
  return redirect(
    `${origin}/_sites/session?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}&return=${returnTo}`,
  );
}
