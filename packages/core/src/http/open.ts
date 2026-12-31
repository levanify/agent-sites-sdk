/** `{app}/open/{siteId}`: hands a console sign-in to a site, which cannot see the console's cookie. */

import { Effect } from "effect";
import { asUser, atLeast, roleIn } from "../actors.ts";
import { Sessions, type Site, Sites, type UserActor } from "../contracts.ts";
import { People } from "../people.ts";
import { Settings } from "../ports.ts";
import { isPublic } from "../sites/access.ts";
import { page } from "./page.tsx";
import { redirect, requireSameOrigin, returnPath, siteOrigin } from "./respond.ts";

/** Who may open the pages of a site. The draft is for those who make it. */
export const canOpen = Effect.fnUntraced(function* (
  site: Site,
  draft: boolean,
  user: UserActor | null,
) {
  const role = user && roleIn(site, user);
  if (draft) return atLeast(role, "editor");
  return role !== null || (yield* isPublic(yield* People, site));
});

/** The address too where there is one, because names are not unique. */
export const nameOf = ({ name, identity }: UserActor) =>
  identity.person.email ? `${name} (${identity.person.email})` : name;

export const handleOpen = Effect.fn("http.open")(function* (request: Request, siteId: string) {
  const url = new URL(request.url);
  const config = yield* Settings;
  const people = yield* People;
  const identity = yield* people.who(request);
  if (!identity) return people.ask(request);
  const user = asUser(identity);

  const site = yield* (yield* Sites).unchecked.find(siteId);
  const draft = url.searchParams.get("draft") === "1";
  if (!site || !(yield* canOpen(site, draft, user)))
    return page({
      status: 404,
      title: "You cannot open this site",
      text: `It does not exist, or it has not been shared with you. You are signed in as ${nameOf(user)}. If someone sent you the link, ask them to share it with you.`,
    });

  const origin = siteOrigin(config, site.slug, draft);
  const returnTo = encodeURIComponent(returnPath(url.searchParams.get("return")));
  const state = url.searchParams.get("state");
  // The site must start the exchange, so that nobody can sign you in as themselves with a link.
  if (!state) return redirect(`${origin}/_sites/signin?return=${returnTo}`);

  // Any public page can send its visitors here. Ask before telling a stranger's page who they are.
  if (request.method === "POST")
    yield* Effect.fromResult(requireSameOrigin(request, new URL(config.appOrigin).origin));
  else if (!roleIn(site, user))
    return page({
      status: 200,
      title: `Continue to ${site.name}?`,
      text: `This signs you in at ${new URL(origin).host}. The site will be able to see your name, ${user.name}.`,
      form: { button: "Continue" },
      formTarget: origin,
    });

  const code = yield* (yield* Sessions).createCode(user, site.id);
  return redirect(
    `${origin}/_sites/session?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}&return=${returnTo}`,
  );
});
