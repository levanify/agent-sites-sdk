import { oauthProvider } from "@better-auth/oauth-provider";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { betterAuth } from "better-auth/minimal";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { z } from "zod";
import { hashToken } from "../ids.ts";
import type { Config, Ports } from "../ports.ts";
import { sqlAdapter } from "./adapter.ts";
import { metadataDocuments } from "./clients.ts";

/** What a person can grant. `offline_access` is OAuth's name for staying connected. */
export const SCOPES = ["read", "write", "publish", "offline_access"] as const;

const DAY = 24 * 60 * 60;

/** The audience of every access token. */
export const mcpResource = (config: Config) => `${config.appOrigin}/mcp`;

/** Keeps the key that signs cookies apart from the one that encrypts secrets. */
export const authSecret = (config: Config) => hashToken(`agent-sites auth\n${config.masterKey}`);

/** Signs someone in once our own code has decided who they are. Not reachable over HTTP. */
const consoleSession = {
  id: "console-session",
  endpoints: {
    startSession: createAuthEndpoint.serverOnly(
      { method: "POST", body: z.object({ userId: z.string() }) },
      async (ctx) => {
        const user = await ctx.context.internalAdapter.findUserById(ctx.body.userId);
        if (!user) throw new APIError("NOT_FOUND");
        const session = await ctx.context.internalAdapter.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        return ctx.json({});
      },
    ),
  },
};

type Oidc = NonNullable<Config["oidc"]>;
const isTrue = (claim: unknown) =>
  claim === true || claim === "true" || claim === 1 || claim === "1";

/** PKCE, state, nonce and the ID token's signature, issuer and audience are checked by the plugin. */
const signInWith = (oidc: Oidc) =>
  genericOAuth({
    config: [
      {
        providerId: "oidc",
        discoveryUrl: `${oidc.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
        clientId: oidc.clientId,
        clientSecret: oidc.clientSecret,
        scopes: ["openid", "email", "profile"],
        requireIdTokenVerification: true,
        mapProfileToUser: (profile) => ({
          name: profile.name || profile.email || "",
          // Entra ID has no `email_verified`; `xms_edov` is its optional claim for the same thing.
          emailVerified: isTrue(profile.email_verified) || isTrue(profile.xms_edov),
        }),
      },
    ],
  });

/**
 * better-auth, set up as our session store and OAuth 2.1 server. Its routes are not served directly:
 * `index.ts` forwards the few we want. With `oidc` it also fetches the provider's configuration when
 * it starts, so only the sign-in routes use that variant.
 *
 * It reads the clock itself, so its rows are compared with `Date.now()` and not `ports.now()`.
 */
export function createServer(ports: Ports, config: Config, secret: string, oidc?: Oidc) {
  const https = config.appOrigin.startsWith("https://");
  return betterAuth({
    baseURL: config.appOrigin,
    basePath: "/",
    secret,
    database: sqlAdapter(ports.control),
    trustedOrigins: [config.appOrigin],
    telemetry: { enabled: false },
    logger: { level: "error" },
    rateLimit: { enabled: false },
    onAPIError: { errorURL: `${config.appOrigin}/signin/error` },
    session: { expiresIn: 30 * DAY, disableSessionRefresh: true },
    account: { storeStateStrategy: "cookie", updateAccountOnSignIn: false },
    user: {
      // Runs at every sign-in through the provider, new account or not.
      validateUserInfo: ({ user }) => {
        // Invites and sharing go by email address, so an address nobody checked is no identity.
        if (!user.emailVerified) return { error: "email_not_verified" };
        const domain = user.email?.split("@").at(-1)?.toLowerCase() ?? "";
        const allowed = oidc?.allowedDomains?.map((name) => name.toLowerCase());
        if (allowed?.length && !allowed.includes(domain)) return { error: "domain_not_allowed" };
      },
    },
    databaseHooks: {
      account: {
        create: {
          // We only wanted to know who it is. Do not keep keys to the provider.
          before: async (account) => ({
            data: { ...account, accessToken: null, refreshToken: null, idToken: null },
          }),
        },
      },
    },
    advanced: {
      cookiePrefix: "agent_sites",
      useSecureCookies: false, // would add `__Secure-`; the session cookie gets the stricter prefix
      defaultCookieAttributes: { secure: https },
      cookies: {
        // Without this prefix a site on a sibling domain could plant the cookie, and finish its
        // author's own sign-in in someone else's browser.
        oauth_state: { name: `${https ? "__Host-" : ""}agent_sites_oauth_state` },
        session_token: { name: https ? "__Host-agent_sites_session" : "agent_sites_session" },
      },
      ipAddress: { disableIpTracking: true },
      backgroundTasks: { handler: (work) => ports.defer(work) },
    },
    plugins: [
      consoleSession,
      oauthProvider({
        loginPage: "/signin",
        consentPage: "/oauth2/consent",
        scopes: [...SCOPES],
        grantTypes: ["authorization_code", "refresh_token"],
        resources: [mcpResource(config)],
        enforcePerClientResources: false, // there is only one
        // Opaque tokens, looked up on every use, so that revoking one works at once.
        disableJwtPlugin: true,
        storeTokens: { hash: hashToken },
        accessTokenExpiresIn: 60 * 60,
        refreshTokenExpiresIn: 30 * DAY,
        // A client whose connection drops during a refresh asks again with the old token. Within
        // this time it gets the same answer; after it, the whole family is revoked.
        refreshTokenReuseInterval: 30,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        extensions: [{ clientDiscovery: metadataDocuments(ports) }],
      }),
      ...(oidc ? [signInWith(oidc)] : []),
    ],
  });
}
export type AuthServer = ReturnType<typeof createServer>;
