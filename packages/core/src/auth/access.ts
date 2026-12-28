/**
 * Who people and agents are, from Agent Access. Takes the place of `index.ts` with its accounts, its
 * API keys and its OAuth server.
 *
 * Whoever is removed there, or signs out everywhere, is out here within a minute.
 */
import {
  type Access,
  AccessError,
  type AgentIdentity,
  createAgents,
  createSignIn,
  type Identity,
} from "@agent-access/client";
import { asked } from "../access.ts";
import { administeredBy } from "../actors.ts";
import { type AgentActor, type AuthService, SCOPES, type UserActor } from "../contracts.ts";
import { json } from "../http/respond.ts";
import type { Context } from "../platform.ts";
import { expiredRows } from "./accounts.ts";
import { clientLabel } from "./connections.ts";
import { messagePage } from "./pages.tsx";
import { CORS, redirect } from "./request.ts";
import { mcpResource } from "./server.ts";
import { createSiteSessions } from "./site-sessions.ts";

const toPerson = (identity: Identity) => ({
  userId: identity.person.id,
  name: identity.person.name,
  email: identity.person.email,
  guest: identity.organizations.length === 0,
  identity,
});
const toUser = (identity: Identity): UserActor => ({ kind: "user", ...toPerson(identity) });
const toAgent = (identity: AgentIdentity): AgentActor => ({
  kind: "agent",
  ...toPerson(identity),
  clientId: identity.agent.id,
  clientName: clientLabel(identity.agent.name),
  scopes: SCOPES.filter((scope) => identity.scopes.includes(scope)),
  siteIds: null,
});

export function createAccessAuth({ ports, config }: Context, access: Access): AuthService {
  const { appOrigin } = config;
  const resource = mcpResource(config);
  const signIn = createSignIn({ access, origin: appOrigin, now: () => ports.now().getTime() });
  const agents = createAgents({ access, resource, scopes: SCOPES });
  const sessions = createSiteSessions(ports);
  const identityOf = (userId: string, fresh = false) => asked(access.identity(userId, { fresh }));

  async function signOut(request: Request): Promise<Response | null> {
    const answer = await signIn.handle(
      new Request(`${appOrigin}/access/signout`, { method: "POST", headers: request.headers }),
    );
    // Not back to our first page: it would sign them straight in again.
    const page = await messagePage(
      200,
      "You are signed out",
      `You may still be signed in to Agent Access, at ${access.settings.url}. On a computer that others use, sign out there too.`,
    );
    for (const cookie of answer?.headers.getSetCookie() ?? [])
      page.headers.append("set-cookie", cookie);
    return page;
  }

  async function answer(request: Request): Promise<Response | null> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/signin" && request.method === "GET") {
      const to = encodeURIComponent(searchParams.get("return") ?? "/");
      return redirect(`${appOrigin}/access/signin?return=${to}`);
    }
    if (pathname === "/signout" && request.method === "POST") return signOut(request);
    return signIn.handle(request);
  }

  return {
    async handle(request) {
      const { pathname } = new URL(request.url);
      const metadata = agents.metadata(request);
      if (metadata) {
        for (const [name, value] of Object.entries(CORS)) metadata.headers.set(name, value);
        return metadata;
      }
      // Agents look for an OAuth server here too, and must not be shown a sign-in page.
      if (/^\/(\.well-known|oauth2)\//.test(pathname))
        return json({ error: "not_found" }, 404, CORS);
      try {
        return await answer(request);
      } catch (error) {
        if (!(error instanceof AccessError)) throw error;
        return messagePage(error.status, "That did not work", error.message);
      }
    },
    async currentUser(request) {
      if (!request.headers.has("cookie")) return null;
      const identity = await asked(signIn.who(request));
      return identity && toUser(identity);
    },
    async currentAgent(request) {
      const found = await asked(agents.who(request));
      return found instanceof Response ? null : toAgent(found);
    },
    // Without a token, the answer is never an agent.
    challenge: async () => (await agents.who(new Request(resource))) as Response,

    async user(userId) {
      const identity = await identityOf(userId);
      if (!identity) return null;
      const { name, email, guest } = toPerson(identity);
      const isAdmin = administeredBy(toUser(identity)).length > 0;
      return { id: userId, name, email, guest, isAdmin };
    },
    /**
     * Agent Access answers about a connection only when its token is shown. So an agent that was
     * disconnected keeps the links it has, but they allow no more than its person may do.
     */
    async currentActor(actor) {
      const now = await identityOf(actor.userId, true);
      const before = actor.identity;
      if (!now || !before || now.signedOutAt !== before.signedOutAt) return null;
      if (actor.kind === "user") return toUser(now);
      const organizations = now.organizations.filter(({ id }) =>
        before.organizations.some((organization) => organization.id === id),
      );
      // They left the organization it worked for.
      if (before.organizations.length && !organizations.length) return null;
      const principals = now.principals.filter((each) => before.principals.includes(each));
      return { ...actor, ...toPerson({ ...now, organizations, principals }) };
    },

    createSiteCode: sessions.createSiteCode,
    async redeemSiteCode(siteId, code) {
      const userId = await sessions.claimCode(siteId, code);
      const identity = userId && (await identityOf(userId, true));
      if (!identity) return null;
      const token = await sessions.start(siteId, identity.person.id, identity.signedOutAt);
      ports.defer(ports.control.batch(expiredRows(ports.now())).catch(() => {}));
      return { token, user: toUser(identity) };
    },
    async siteUser(siteId, token) {
      const session = await sessions.find(siteId, token);
      if (!session) return null;
      let identity = await identityOf(session.user_id);
      // What is remembered is from before this session, which began on another server of ours.
      if (identity && (identity.signedOutAt ?? "") < (session.signed_out_at ?? ""))
        identity = await identityOf(session.user_id, true);
      return identity?.signedOutAt === session.signed_out_at ? toUser(identity) : null;
    },
    endSiteSession: sessions.endSiteSession,
  };
}
