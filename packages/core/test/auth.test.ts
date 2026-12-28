import { getAuthTables } from "better-auth/db";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createAuth } from "../src/auth/index.ts";
import { authSecret, createServer } from "../src/auth/server.ts";
import type { AccountsService, AuthService, Services, UserActor } from "../src/contracts.ts";
import { all } from "../src/db/sql.ts";
import { createPlatform } from "../src/platform.ts";
import type { Config, Outbound } from "../src/ports.ts";
import { jsonOf, type TestPorts, testConfig, testPorts } from "./support.ts";

const START = new Date("2027-01-15T08:00:00.000Z");
const APP = testConfig.appOrigin;
const MCP = `${APP}/mcp`;
const LOOPBACK = "http://127.0.0.1:33418/callback";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let ports: TestPorts;
let config: Config;
let auth: AuthService;
let accounts: AccountsService;
let services: Services;
let deferred: Promise<unknown>[];

/** better-auth reads the clock itself, so both clocks move together. */
function setClock(ms: number) {
  ports.clock = new Date(START.getTime() + ms);
  vi.setSystemTime(ports.clock);
}

async function setup(options: Partial<Config> = {}, outbound?: Outbound) {
  config = { ...testConfig, ...options };
  ports = await testPorts(outbound);
  deferred = [];
  ports.defer = (work) => void deferred.push(work);
  services = createPlatform(ports, config).services;
  auth = services.auth;
  accounts = services.accounts as AccountsService;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  await setup();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A person's browser: keeps cookies and sends the Origin of the page a form is on. */
class Browser {
  cookies = new Map<string, string>();
  setCookies: string[] = [];
  address = "203.0.113.1";

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("x-forwarded-for", this.address);
    if (this.cookies.size)
      headers.set(
        "cookie",
        [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    const request = new Request(new URL(path, config.appOrigin), { ...init, headers });
    const response = await auth.handle(request);
    if (!response) throw new Error(`Nobody handles ${path}`);
    this.setCookies = response.headers.getSetCookie();
    for (const cookie of this.setCookies) {
      const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      if (/max-age=0/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
  post(path: string, form: [string, string][] = [], origin: string | null = config.appOrigin) {
    return this.send(path, {
      method: "POST",
      body: new URLSearchParams(form),
      headers: origin === null ? {} : { origin },
    });
  }
  user() {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    return auth.currentUser(new Request(APP, { headers: { cookie } }));
  }
}

/** A site of `owner` with an invite to it. `page` is the path of the invite. */
async function inviteTo(owner: UserActor, email: string, name = "Trip") {
  const site = await services.sites.create(owner, { name });
  const { url } = await services.sites.invite(owner, site.id, { email, role: "viewer" });
  return { site, page: new URL(url).pathname };
}
/** Accept an invite as someone without an account, up to being on the site. */
async function joinAsGuest(owner: UserActor, email = "gus@example.net") {
  const { site, page } = await inviteTo(owner, email);
  const browser = new Browser();
  await browser.post(new URL((await accounts.signInLinkFor(email, page)) as string).pathname);
  const guest = (await browser.user()) as UserActor;
  await services.sites.acceptInvite(guest, page.replace("/invites/", ""));
  return { browser, guest, site };
}

const location = (response: Response) => response.headers.get("location") ?? "";
const ownerForm = (more: [string, string][] = []): [string, string][] => [
  ["key", "test-owner-key"],
  ["name", "Olive Owner"],
  ["email", "Olive@Example.com"],
  ...more,
];
async function signInOwner(browser = new Browser()) {
  const response = await browser.post("/signin", ownerForm());
  expect(response.status).toBe(303);
  return { browser, owner: (await browser.user()) as UserActor };
}
/** Follow an admin's link as the person who received it. */
async function signInMember(owner: UserActor, email = "mia@example.com") {
  const { url } = await accounts.createSignInLink(owner, { email, name: "Mia Member" });
  const browser = new Browser();
  await browser.post(new URL(url).pathname);
  return { browser, member: (await browser.user()) as UserActor };
}

describe("signing in", () => {
  test("the owner key makes the admin once and signs the same person in afterwards", async () => {
    const first = new Browser();
    expect(await (await first.send("/signin")).text()).toContain("Your email");
    const response = await first.post("/signin", ownerForm([["return", "/sites?tab=mine"]]));
    expect(location(response)).toBe(`${APP}/sites?tab=mine`);
    const session = first.setCookies.find((cookie) => cookie.startsWith("agent_sites_session="));
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/SameSite=Lax/i);
    expect(session).toMatch(new RegExp(`Max-Age=${30 * 24 * 60 * 60}`, "i"));
    const owner = await first.user();
    expect(owner).toMatchObject({ kind: "user", name: "Olive Owner", email: "olive@example.com" });

    const second = new Browser();
    expect(await (await second.send("/signin")).text()).not.toContain("Your email");
    await second.post("/signin", [
      ["key", "test-owner-key"],
      ["name", "Someone Else"],
      ["email", "else@example.com"],
    ]);
    expect(await second.user()).toEqual(owner);
    expect(await accounts.listUsers(owner as UserActor)).toMatchObject([
      { email: "olive@example.com", isAdmin: true },
    ]);

    setClock(30 * DAY + MINUTE);
    expect(await first.user()).toBeNull();
  });

  test("on https the cookie is Secure and locked to the host", async () => {
    await setup({ appOrigin: "https://sites.example.com" });
    const { browser } = await signInOwner();
    expect(browser.setCookies.join("\n")).toMatch(/__Host-agent_sites_session=[^\n]*; Path=\/;/);
    expect(browser.setCookies.every((cookie) => /; Secure/i.test(cookie))).toBe(true);
    expect(browser.setCookies.join()).not.toMatch(/Domain=/i);
  });

  test("guessing the owner key is stopped, for that address only", async () => {
    const attacker = new Browser();
    for (let i = 0; i < 10; i++)
      expect((await attacker.post("/signin", [["key", `guess-${i}`]])).status).toBe(403);
    expect((await attacker.post("/signin", ownerForm())).status).toBe(429);
    expect(await attacker.user()).toBeNull();

    const owner = new Browser();
    owner.address = "198.51.100.7";
    expect((await owner.post("/signin", ownerForm())).status).toBe(303);
    setClock(15 * MINUTE);
    expect((await attacker.post("/signin", ownerForm())).status).toBe(303);
  });

  test("an empty owner key opens nothing", async () => {
    await setup({ ownerKey: "" });
    expect((await new Browser().post("/signin", [["key", ""]])).status).toBe(403);
  });

  test("it only ever returns to this server", async () => {
    const outside = [
      "https://evil.test/",
      "//evil.test",
      "/\\evil.test",
      "/\t/evil.test",
      "javascript:x",
    ];
    for (const path of [...outside, "/.//evil.test"]) {
      const response = await new Browser().post("/signin", ownerForm([["return", path]]));
      expect(new URL(location(response)).origin, path).toBe(APP);
      setClock(ports.clock.getTime() - START.getTime() + 15 * MINUTE);
    }
  });

  test("forms from another origin, or from nowhere, are refused", async () => {
    const { browser, owner } = await signInOwner();
    const { url } = await accounts.createSignInLink(owner, {
      email: "mia@example.com",
      name: "Mia",
    });
    for (const origin of ["https://evil.test", "http://notes.localhost:8787", "null", null])
      for (const path of ["/signin", "/signout", "/oauth2/consent", new URL(url).pathname])
        expect((await browser.post(path, ownerForm(), origin)).status, `${path} ${origin}`).toBe(
          403,
        );
    expect(await browser.user()).toEqual(owner);
    expect((await new Browser().send(new URL(url).pathname)).status).toBe(200);
  });

  test("signing out ends the session itself, not only the cookie", async () => {
    const { browser } = await signInOwner();
    const stolen = new Map(browser.cookies);
    expect((await browser.send("/signout")).status).toBe(405);
    expect(location(await browser.post("/signout"))).toBe(`${APP}/signin`);
    browser.cookies = stolen;
    expect(await browser.user()).toBeNull();
  });

  test("pages may not be framed or run foreign scripts", async () => {
    const policy = (await new Browser().send("/signin")).headers.get("content-security-policy");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("default-src 'none'");
    const page = await new Browser().send(
      "/signin?return=/%22%3E%3Cscript%3Ealert(1)%3C/script%3E",
    );
    expect(await page.text()).not.toContain("<script>alert");
  });
});

describe("sign-in links", () => {
  test("opening one changes nothing; continuing works once, within 7 days", async () => {
    const { owner } = await signInOwner();
    const { url } = await accounts.createSignInLink(owner, {
      email: "Mia@Example.com",
      name: "Mia",
    });
    const path = new URL(url).pathname;
    for (let i = 0; i < 3; i++) expect((await new Browser().send(path)).status).toBe(200);
    expect(await accounts.findUserByEmail("mia@example.com")).toBeNull();

    const tries = [new Browser(), new Browser()];
    await Promise.all(tries.map((browser) => browser.post(path)));
    const users = await Promise.all(tries.map((browser) => browser.user()));
    expect(users.filter(Boolean)).toMatchObject([{ email: "mia@example.com" }]);
    expect((await new Browser().send(path)).status).toBe(404);

    const late = await accounts.createSignInLink(owner, { email: "leo@example.com", name: "Leo" });
    setClock(7 * DAY + MINUTE);
    expect((await new Browser().post(new URL(late.url).pathname)).status).toBe(404);
  });

  test("only the admin can make them", async () => {
    const { owner } = await signInOwner();
    const { member } = await signInMember(owner);
    const link = { email: "olive@example.com", name: "Olive" };
    await expect(accounts.createSignInLink(member, link)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(accounts.listUsers(member)).rejects.toMatchObject({ code: "forbidden" });
  });

  test("an invite makes a new account but never signs in to one that exists", async () => {
    const { owner } = await signInOwner();
    const forOwner = await inviteTo(owner, owner.email);
    expect(await accounts.signInLinkFor("Olive@example.com", forOwner.page)).toBeNull();

    // Made before Mia's account existed, opened after.
    const { page } = await inviteTo(owner, "mia@example.com");
    const early = (await accounts.signInLinkFor("mia@example.com", page)) as string;
    await signInMember(owner);
    const inviter = new Browser();
    const response = await inviter.post(new URL(early).pathname);
    expect(location(response)).toBe(`${APP}/signin?return=${encodeURIComponent(page)}`);
    expect(await inviter.user()).toBeNull();

    const fresh = await inviteTo(owner, "new@example.com");
    const link = (await accounts.signInLinkFor("new@example.com", fresh.page)) as string;
    const guest = new Browser();
    expect(location(await guest.post(new URL(link).pathname))).toBe(`${APP}${fresh.page}`);
    expect(await guest.user()).toMatchObject({ email: "new@example.com" });
  });

  test("an invite that was replaced, withdrawn or has expired makes no account", async () => {
    const { owner } = await signInOwner();
    const email = "gus@example.net";
    const spoilt: ((siteId: string) => unknown)[] = [
      (siteId) => services.sites.invite(owner, siteId, { email, role: "viewer" }),
      (siteId) => services.sites.trash(owner, siteId),
      () => setClock(7 * DAY + MINUTE / 2),
    ];
    for (const spoil of spoilt) {
      setClock(0);
      const { site, page } = await inviteTo(owner, email);
      setClock(MINUTE); // so the link outlasts the invite
      const path = new URL((await accounts.signInLinkFor(email, page)) as string).pathname;
      expect((await new Browser().send(path)).status).toBe(200);
      await spoil(site.id);
      const browser = new Browser();
      expect((await browser.send(path)).status).toBe(404);
      expect((await browser.post(path)).status).toBe(404);
      expect(await accounts.findUserByEmail(email)).toBeNull();
    }
  });

  test("the owner's link takes an account back from whoever opened its invite first", async () => {
    const { owner } = await signInOwner();
    const { page } = await inviteTo(owner, "mia@example.com");
    const invite = await accounts.signInLinkFor("mia@example.com", page);
    const inviter = new Browser();
    await inviter.post(new URL(invite as string).pathname);
    const intruder = (await inviter.user()) as UserActor;
    const { key } = await accounts.createApiKey(intruder, {
      name: "x",
      scopes: ["read"],
      siteIds: null,
    });

    const { browser, member } = await signInMember(owner);
    expect(member.userId).toBe(intruder.userId);
    expect(await inviter.user()).toBeNull();
    expect(await agentWith(key)).toBeNull();
    // Now that the address is confirmed, a further link disturbs nobody.
    await signInMember(owner);
    expect(await browser.user()).toEqual(member);
  });
});

const agentWith = (token: string) =>
  auth.currentAgent(new Request(MCP, { headers: { authorization: `Bearer ${token}` } }));

describe("guests", () => {
  const refused = { code: "forbidden", message: expect.stringContaining("Ask the server's owner") };

  test("open only what they were added to, and make or invite nothing", async () => {
    const { owner } = await signInOwner();
    const { guest, site } = await joinAsGuest(owner);
    expect(owner.guest).toBe(false);
    expect(guest.guest).toBe(true);
    const shared = await services.sites.create(owner, { name: "Payroll" });
    await services.sites.setVisibility(owner, shared.id, "organization");
    const { key } = await accounts.createApiKey(guest, {
      name: "x",
      scopes: ["read", "write", "publish"],
      siteIds: null,
    });
    const agent = await agentWith(key);
    if (!agent) throw new Error("no agent");
    const { member } = await signInMember(owner);

    expect(await services.sites.get(member, shared.id)).toMatchObject({ role: "viewer" });
    for (const actor of [guest, agent]) {
      expect(await services.sites.get(actor, site.id)).toMatchObject({ role: "viewer" });
      await expect(services.sites.get(actor, shared.id)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(services.sites.create(actor, { name: "Mine" })).rejects.toMatchObject(refused);
      await expect(
        services.transfer.importSite(actor, new Uint8Array(3), {}),
      ).rejects.toMatchObject(refused);
    }
    await expect(
      services.sites.invite(guest, site.id, { email: "x@example.com", role: "viewer" }),
    ).rejects.toMatchObject(refused);

    await services.sites.setVisibility(owner, shared.id, "public");
    expect(await services.sites.get(guest, shared.id)).toMatchObject({ role: "viewer" });
  });

  test("become members through a sign-in link from the admin, and keep their sites", async () => {
    const { owner } = await signInOwner();
    const { guest, site } = await joinAsGuest(owner);
    const { member } = await signInMember(owner, guest.email);
    expect(member).toMatchObject({ userId: guest.userId, guest: false });
    expect(await services.sites.unchecked.membership(site.id, member)).toBe("viewer");
    await services.sites.create(member, { name: "Mine" });
  });
});

describe("removing a person", () => {
  test("ends everything they had at once and puts their sites in the admin's trash", async () => {
    const { owner } = await signInOwner();
    const { browser, member } = await signInMember(owner);
    const theirs = await services.sites.create(member, { name: "Mia's site" });
    const trashed = await services.sites.create(member, { name: "Old" });
    await services.sites.trash(member, trashed.id);
    const other = await services.sites.create(owner, { name: "Olive's site" });
    const { url } = await services.sites.invite(owner, other.id, {
      email: member.email,
      role: "editor",
    });
    await services.sites.acceptInvite(member, url.split("/").at(-1) as string);
    await services.sites.commit(member, theirs.id, {
      baseVersion: 0,
      changes: [{ path: "site.json", content: JSON.stringify({ format: 1, name: "Mia's" }) }],
      message: "one",
    });
    await services.sites.publish(member, theirs.id, 1);
    await services.sites.setVisibility(member, theirs.id, "public");
    const { key } = await accounts.createApiKey(member, {
      name: "x",
      scopes: ["read"],
      siteIds: null,
    });
    const { clientId, access_token, refresh_token } = await connect(browser);
    const session = await auth.redeemSiteCode(
      theirs.id,
      await auth.createSiteCode(member.userId, theirs.id),
    );
    const code = await auth.createSiteCode(member.userId, theirs.id);
    const link = await accounts.createSignInLink(owner, { email: member.email, name: "Mia" });
    const byThem = await services.sites.invite(member, theirs.id, {
      email: "friend@example.com",
      role: "editor",
    });
    const forThem = await services.sites.invite(owner, other.id, {
      email: member.email,
      role: "editor",
    });

    await accounts.removeUser(owner, member.userId);

    expect(await browser.user()).toBeNull();
    expect(await agentWith(key)).toBeNull();
    expect(await agentWith(access_token)).toBeNull();
    expect((await refresh(clientId, refresh_token)).status).toBe(400);
    expect(await auth.siteUser(theirs.id, session?.token as string)).toBeNull();
    expect(await auth.redeemSiteCode(theirs.id, code)).toBeNull();
    expect((await new Browser().post(new URL(link.url).pathname)).status).toBe(404);
    for (const { url } of [byThem, forThem])
      expect(await services.sites.invitation(url.split("/").at(-1) as string)).toBeNull();
    expect(await accounts.listUsers(owner)).toMatchObject([{ id: owner.userId }]);

    // Neither live for visitors nor trusted by the admin's agents, until the admin decides.
    await expect(services.sites.get(owner, theirs.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await services.sites.list(owner)).toMatchObject([{ id: other.id }]);
    const trash = await services.sites.listTrash(owner);
    expect(trash.map((site) => site.id).sort()).toEqual([theirs.id, trashed.id].sort());
    expect(await services.sites.restore(owner, theirs.id)).toMatchObject({
      role: "owner",
      ownerId: owner.userId,
      visibility: "private",
    });
    expect(await services.sites.members(owner, theirs.id)).toMatchObject([{ role: "owner" }]);
    expect(await services.sites.members(owner, other.id)).toHaveLength(1);
    const entries = await services.sites.activity(owner, theirs.id);
    expect(entries.find((entry) => entry.action === "site.taken_over")).toMatchObject({
      by: { label: "Olive Owner" },
      detail: { name: "Mia Member" },
    });
    const elsewhere = await services.sites.activity(owner, other.id);
    expect(elsewhere.map((entry) => entry.action)).toContain("member.removed");
  });

  test("is for the admin, and never of the admin", async () => {
    const { owner } = await signInOwner();
    const { member } = await signInMember(owner);
    await expect(accounts.removeUser(member, owner.userId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(accounts.removeUser(member, member.userId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(accounts.removeUser(owner, owner.userId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(accounts.removeUser(owner, "user_gone")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await accounts.listUsers(owner)).toHaveLength(2);
  });
});

describe("API keys", () => {
  test("work until revoked, are stored hashed, and note their use once a minute", async () => {
    const { owner } = await signInOwner();
    const { member } = await signInMember(owner);
    const { key, connection } = await accounts.createApiKey(owner, {
      name: "Nightly import",
      scopes: ["publish", "read"],
      siteIds: ["site_1"],
    });
    expect(key).toMatch(/^ask_/);
    expect(
      JSON.stringify(await all(ports.control, { sql: "SELECT * FROM auth_api_key" })),
    ).not.toContain(key);
    expect(await agentWith(key)).toEqual({
      kind: "agent",
      userId: owner.userId,
      name: "Olive Owner",
      email: "olive@example.com",
      guest: false,
      clientId: connection.id,
      clientName: "Nightly import",
      scopes: ["read", "publish"],
      siteIds: ["site_1"],
    });

    const lastUsed = async () => {
      await Promise.all(deferred);
      return (await accounts.connections(owner))[0]?.lastUsedAt;
    };
    expect(await lastUsed()).toBe(START.toISOString());
    setClock(MINUTE / 2);
    await agentWith(key);
    expect(await lastUsed()).toBe(START.toISOString());
    setClock(2 * MINUTE);
    await agentWith(key);
    expect(await lastUsed()).toBe(ports.clock.toISOString());

    await expect(accounts.revoke(member, connection.id)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await agentWith(key)).not.toBeNull();
    await accounts.revoke(owner, connection.id);
    expect(await agentWith(key)).toBeNull();
    expect(await accounts.connections(owner)).toEqual([]);
  });
});

describe("sessions on sites", () => {
  test("a code works once, on its own site, for a minute; the session is for that site", async () => {
    const { browser, owner } = await signInOwner();
    const code = await auth.createSiteCode(owner.userId, "site_1");
    expect(await auth.redeemSiteCode("site_2", code)).toBeNull();
    const both = await Promise.all([
      auth.redeemSiteCode("site_1", code),
      auth.redeemSiteCode("site_1", code),
    ]);
    const [session, ...others] = both.filter((result) => result !== null);
    expect(others).toEqual([]);
    const token = session?.token as string;
    expect(await auth.siteUser("site_1", token)).toEqual(owner);
    expect(await auth.siteUser("site_2", token)).toBeNull();

    await browser.post("/signout");
    expect(await auth.siteUser("site_1", token)).toEqual(owner);
    setClock(7 * DAY + 1);
    expect(await auth.siteUser("site_1", token)).toBeNull();

    const slow = await auth.createSiteCode(owner.userId, "site_1");
    setClock(7 * DAY + MINUTE + 2);
    expect(await auth.redeemSiteCode("site_1", slow)).toBeNull();
  });

  test("can be ended early", async () => {
    const { owner } = await signInOwner();
    const code = await auth.createSiteCode(owner.userId, "site_1");
    const token = (await auth.redeemSiteCode("site_1", code))?.token as string;
    await auth.endSiteSession("site_1", token);
    expect(await auth.siteUser("site_1", token)).toBeNull();
  });
});

// OAuth, as an MCP client does it.

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const VERIFIER = "a-verifier-that-is-long-enough-for-the-rules-0123456789";
const challengeFor = async (verifier: string) =>
  base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));

const json = (path: string, body: unknown) =>
  new Browser().send(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
async function register(more: Record<string, unknown> = {}): Promise<string> {
  const response = await json("/oauth2/register", {
    client_name: "Claude Code",
    redirect_uris: ["http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "none",
    ...more,
  });
  expect(response.status).toBeLessThan(300);
  return (await jsonOf<{ client_id: string }>(response)).client_id;
}
async function authorizePath(clientId: string, more: Record<string, string | null> = {}) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: LOOPBACK,
    scope: "read write publish offline_access",
    state: "client-state",
    code_challenge: await challengeFor(VERIFIER),
    code_challenge_method: "S256",
    resource: MCP,
  });
  for (const [name, value] of Object.entries(more))
    value === null ? query.delete(name) : query.set(name, value);
  return `/oauth2/authorize?${query}`;
}
const hiddenRequest = (html: string) =>
  (/name="request" value="([^"]*)"/.exec(html)?.[1] ?? "").replaceAll("&amp;", "&");
/** Opens the consent page and returns its HTML. */
async function askConsent(browser: Browser, path: string) {
  const redirected = await browser.send(path);
  expect(location(redirected)).toContain("/oauth2/consent?");
  const page = await browser.send(location(redirected));
  expect(page.status).toBe(200);
  return { page, html: await page.text() };
}
async function allow(
  browser: Browser,
  path: string,
  scopes = ["read", "write", "publish", "offline_access"],
) {
  const { html } = await askConsent(browser, path);
  const answer = await browser.post("/oauth2/consent", [
    ["request", hiddenRequest(html)],
    ["answer", "allow"],
    ...scopes.map((scope): [string, string] => ["scope", scope]),
  ]);
  return new URL(location(answer));
}
interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}
async function token(form: Record<string, string>) {
  const response = await new Browser().send("/oauth2/token", {
    method: "POST",
    body: new URLSearchParams(form),
  });
  return { status: response.status, body: await jsonOf<Tokens>(response) };
}
const exchange = (clientId: string, code: string | null, more: Record<string, string> = {}) =>
  token({
    grant_type: "authorization_code",
    client_id: clientId,
    code: code ?? "",
    redirect_uri: LOOPBACK,
    code_verifier: VERIFIER,
    resource: MCP,
    ...more,
  });
const refresh = (clientId: string, refreshToken: string, more: Record<string, string> = {}) =>
  token({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, ...more });
async function connect(browser: Browser, scopes?: string[]) {
  const clientId = await register();
  const back = await allow(browser, await authorizePath(clientId), scopes);
  const { status, body } = await exchange(clientId, back.searchParams.get("code"));
  expect(status).toBe(200);
  return { clientId, back, ...(body as { access_token: string; refresh_token: string }) };
}

describe("OAuth for MCP clients", () => {
  test("the whole way from a 401 to a revoked connection", async () => {
    const refused = await auth.challenge();
    expect(refused.status).toBe(401);
    const wanted = refused.headers.get("www-authenticate") ?? "";
    expect(wanted).toContain('scope="read write publish"');
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(wanted)?.[1] as string;
    const resource = await (await new Browser().send(metadataUrl)).json();
    expect(resource).toMatchObject({ resource: MCP, authorization_servers: [APP] });
    const metadata = await jsonOf<Record<string, unknown>>(
      new Browser().send("/.well-known/oauth-authorization-server"),
    );
    expect(metadata).toMatchObject({
      issuer: APP,
      authorization_endpoint: `${APP}/oauth2/authorize`,
      token_endpoint: `${APP}/oauth2/token`,
      registration_endpoint: `${APP}/oauth2/register`,
      revocation_endpoint: `${APP}/oauth2/revoke`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      scopes_supported: ["read", "write", "publish", "offline_access"],
    });
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.introspection_endpoint).toBeUndefined();

    const clientId = await register();
    const browser = new Browser();
    const path = await authorizePath(clientId);
    const toSignIn = await browser.send(path);
    const signIn = new URL(location(toSignIn));
    expect(signIn.pathname).toBe("/signin");
    const signedIn = await browser.post(
      "/signin",
      ownerForm([["return", signIn.searchParams.get("return") ?? ""]]),
    );
    expect(location(signedIn)).toBe(`${APP}${path}`);

    const { page, html } = await askConsent(browser, path);
    expect(html).toContain("Claude Code");
    expect(html).toContain("chose this name itself");
    expect(html).toContain("127.0.0.1:33418");
    expect(html).toContain("every site you can open");
    expect(html.match(/type="checkbox"/g)).toHaveLength(4);
    expect(page.headers.get("content-security-policy")).toContain(
      "form-action 'self' http://127.0.0.1:33418;",
    );
    const back = await allow(browser, path);
    expect(`${back.origin}${back.pathname}`).toBe(LOOPBACK);
    expect(back.searchParams.get("state")).toBe("client-state");
    expect(back.searchParams.get("iss")).toBe(APP);

    const { body } = await exchange(clientId, back.searchParams.get("code"));
    expect(body.expires_in).toBeLessThanOrEqual(3600);
    const [connection] = await accounts.connections((await browser.user()) as UserActor);
    expect(connection).toMatchObject({ kind: "oauth", name: "Claude Code", siteIds: null });
    expect(await agentWith(body.access_token)).toMatchObject({
      email: "olive@example.com",
      clientId: connection?.id,
      clientName: "Claude Code",
      scopes: ["read", "write", "publish"],
      siteIds: null,
    });

    setClock(61 * MINUTE);
    expect(await agentWith(body.access_token)).toBeNull();
    const renewed = await refresh(clientId, body.refresh_token);
    expect(renewed.status).toBe(200);
    expect(renewed.body.refresh_token).not.toBe(body.refresh_token);
    expect(await agentWith(renewed.body.access_token)).not.toBeNull();

    await accounts.revoke((await browser.user()) as UserActor, connection?.id as string);
    expect(await agentWith(renewed.body.access_token)).toBeNull();
    expect((await refresh(clientId, renewed.body.refresh_token)).status).toBe(400);
  });

  test("using an old refresh token again ends the connection's tokens", async () => {
    const { browser } = await signInOwner();
    const { clientId, refresh_token } = await connect(browser);
    const renewed = await refresh(clientId, refresh_token);
    setClock(MINUTE);
    expect((await refresh(clientId, refresh_token)).status).toBe(400);
    expect(await agentWith(renewed.body.access_token)).toBeNull();
    expect((await refresh(clientId, renewed.body.refresh_token)).status).toBe(400);
  });

  test("a code needs its verifier and redirect, and using it twice revokes what it gave", async () => {
    const { browser } = await signInOwner();
    const clientId = await register();
    const back = await allow(browser, await authorizePath(clientId));
    const code = back.searchParams.get("code");
    const otherClient = await register();
    expect(
      (await exchange(clientId, code, { code_verifier: `${VERIFIER}x` })).status,
    ).toBeGreaterThanOrEqual(400);
    expect((await exchange(otherClient, code)).status).toBeGreaterThanOrEqual(400);
    const again = (await allow(browser, await authorizePath(clientId))).searchParams.get("code");
    const wrongPlace = await exchange(clientId, again, {
      redirect_uri: "http://127.0.0.1:1/other",
    });
    expect(wrongPlace.status).toBeGreaterThanOrEqual(400);

    const third = (await allow(browser, await authorizePath(clientId))).searchParams.get("code");
    const good = await exchange(clientId, third);
    expect(good.status).toBe(200);
    expect((await exchange(clientId, third)).status).toBeGreaterThanOrEqual(400);
    expect(await agentWith(good.body.access_token)).toBeNull();
  });

  test("tokens are only for this server's MCP address", async () => {
    const { browser } = await signInOwner();
    const clientId = await register();
    const elsewhere = await browser.send(
      await authorizePath(clientId, { resource: "https://other.test/mcp" }),
    );
    expect(location(elsewhere)).toContain("error=invalid_target");

    // A client that leaves `resource` out gets the right one.
    const back = await allow(browser, await authorizePath(clientId, { resource: null }));
    const code = back.searchParams.get("code");
    const { body } = await token({
      grant_type: "authorization_code",
      client_id: clientId,
      code: code ?? "",
      redirect_uri: LOOPBACK,
      code_verifier: VERIFIER,
    });
    expect(await agentWith(body.access_token)).not.toBeNull();
    const other = await refresh(clientId, body.refresh_token, {
      resource: "https://other.test/mcp",
    });
    expect(other.status).toBe(400);
    await ports.control.batch([
      { sql: `UPDATE auth_oauth_access_token SET resources = '["https://other.test/mcp"]'` },
    ]);
    expect(await agentWith(body.access_token)).toBeNull();
  });

  test("a client in a web page may discover, register and get tokens, but not act as the person", async () => {
    const { browser } = await signInOwner();
    const clientId = await register();
    const code = (await allow(browser, await authorizePath(clientId))).searchParams.get("code");
    const page = new Browser();
    const origin = "https://client.example.com";
    const metadata = [
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ];
    const headers = { origin, "access-control-request-method": "POST" };
    for (const path of [...metadata, "/oauth2/register", "/oauth2/token"]) {
      const preflight = await page.send(path, { method: "OPTIONS", headers });
      expect(preflight.status, path).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("Content-Type");
      expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
    }
    for (const path of metadata) {
      const response = await page.send(path, { headers: { origin } });
      expect(response.headers.get("access-control-allow-origin"), path).toBe("*");
    }
    const answered = await page.post(
      "/oauth2/token",
      [
        ["grant_type", "authorization_code"],
        ["client_id", clientId],
        ["code", code ?? ""],
        ["redirect_uri", LOOPBACK],
        ["code_verifier", VERIFIER],
      ],
      origin,
    );
    expect(answered.status).toBe(200);
    expect(answered.headers.get("access-control-allow-origin")).toBe("*");
    const refused = await page.post(
      "/oauth2/token",
      [["grant_type", "authorization_code"]],
      origin,
    );
    expect(refused.status).toBe(400);
    expect(refused.headers.get("access-control-allow-origin")).toBe("*");

    for (const path of ["/signin", "/oauth2/authorize", "/oauth2/consent", "/signout"]) {
      const preflight = await browser.send(path, { method: "OPTIONS", headers });
      expect(preflight.status, path).toBe(405);
      const response = await browser.send(path, { headers: { origin } });
      expect(response.headers.get("access-control-allow-origin"), path).toBeNull();
    }
  });

  test("a client cannot register a redirect that is unencrypted or runs script", async () => {
    for (const uri of ["http://evil.test/cb", "http://192.168.1.4/cb", "javascript:alert(1)"]) {
      const response = await json("/oauth2/register", {
        redirect_uris: [uri],
        token_endpoint_auth_method: "none",
      });
      expect(response.status, uri).toBe(400);
    }
  });

  test("redirects go only where the client registered, on any port of this computer", async () => {
    const { browser } = await signInOwner();
    const web = "https://claude.ai/api/mcp/auth_callback";
    const clientId = await register({ redirect_uris: [web] });
    for (const redirect_uri of [
      "https://evil.test/callback",
      `${web}/more`,
      `${web}?x=1`,
      "https://claude.ai:444/api/mcp/auth_callback",
      "http://127.0.0.1:33418/callback",
    ]) {
      const response = await browser.send(await authorizePath(clientId, { redirect_uri }));
      const target = new URL(location(response));
      expect(`${target.origin}${target.pathname}`, redirect_uri).toBe(`${APP}/signin/error`);
      expect((await browser.send(target.href)).status).toBe(400);
    }
    const back = await allow(browser, await authorizePath(clientId, { redirect_uri: web }));
    expect(back.href.startsWith(`${web}?`)).toBe(true);

    const local = await register();
    const port = "http://127.0.0.1:50123/callback";
    expect((await allow(browser, await authorizePath(local, { redirect_uri: port }))).port).toBe(
      "50123",
    );
  });

  test("PKCE with S256 is required", async () => {
    const { browser } = await signInOwner();
    const clientId = await register();
    for (const more of [
      { code_challenge: null, code_challenge_method: null },
      { code_challenge: VERIFIER, code_challenge_method: "plain" },
    ])
      expect(location(await browser.send(await authorizePath(clientId, more)))).toContain("error=");
  });

  test("each permission says what it really allows: only Publish takes a site down", async () => {
    const { browser } = await signInOwner();
    const { html } = await askConsent(browser, await authorizePath(await register()));
    const said = (scope: string) => html.split(`value="${scope}"`)[1]?.split("</label>")[0];
    expect(said("publish")).toContain("trash");
    expect(said("write")).not.toContain("trash");
  });

  test("the person decides, every time, and can allow less", async () => {
    const { browser } = await signInOwner();
    const { clientId, access_token, ...first } = await connect(browser, ["read"]);
    expect(await agentWith(access_token)).toMatchObject({ scopes: ["read"] });
    expect(first.refresh_token).toBeUndefined();
    // Asked again although it was allowed before, and although the client says not to.
    const { html } = await askConsent(browser, await authorizePath(clientId, { prompt: "none" }));

    const nothing = await browser.post("/oauth2/consent", [
      ["request", hiddenRequest(html)],
      ["answer", "allow"],
      ["scope", "offline_access"],
    ]);
    expect(nothing.status).toBe(400);
    const more = await browser.post("/oauth2/consent", [
      ["request", hiddenRequest(html)],
      ["answer", "allow"],
      ["scope", "read"],
      ["scope", "admin"],
    ]);
    expect(location(more)).not.toContain("code=");
    const forged = await browser.post("/oauth2/consent", [
      ["request", hiddenRequest(html).replace("33418", "44444")],
      ["answer", "allow"],
      ["scope", "read"],
    ]);
    expect(location(forged)).not.toContain("code=");
    const denied = await browser.post("/oauth2/consent", [
      ["request", hiddenRequest(html)],
      ["answer", "deny"],
    ]);
    expect(location(denied)).toContain("error=access_denied");
    expect(location(denied).startsWith(LOOPBACK)).toBe(true);
  });

  test("nothing from before a disconnect works once the client is allowed again", async () => {
    const { browser, owner } = await signInOwner();
    const { clientId, access_token, refresh_token } = await connect(browser);
    const path = await authorizePath(clientId);
    const pending = (await allow(browser, path)).searchParams.get("code");
    const crossing = (await allow(browser, path)).searchParams.get("code");
    const [connection] = await accounts.connections(owner);
    await accounts.revoke(owner, connection?.id as string);
    const crossed = await exchange(clientId, crossing);

    const back = await allow(browser, path);
    expect((await exchange(clientId, pending)).status).toBe(400);
    for (const old of [access_token, crossed.body.access_token])
      expect(await agentWith(old)).toBeNull();
    for (const old of [refresh_token, crossed.body.refresh_token])
      expect((await refresh(clientId, old)).status).toBe(400);
    const again = await exchange(clientId, back.searchParams.get("code"));
    expect(await agentWith(again.body.access_token)).not.toBeNull();
  });

  test("a client's name cannot inject markup", async () => {
    const { browser } = await signInOwner();
    const clientId = await register({ client_name: "<img src=x>\u202eevil" });
    const { html } = await askConsent(browser, await authorizePath(clientId));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("\u202e");
  });

  test("a client that runs in a browser can reach every endpoint for programs", async () => {
    for (const path of ["/oauth2/token", "/oauth2/register", "/oauth2/revoke"]) {
      const asked = await new Browser().send(path, { method: "OPTIONS" });
      expect([path, asked.status, asked.headers.get("access-control-allow-origin")]).toEqual([
        path,
        204,
        "*",
      ]);
    }
  });

  test("a client can give its token back", async () => {
    const { browser } = await signInOwner();
    const { clientId, access_token } = await connect(browser);
    const response = await new Browser().send("/oauth2/revoke", {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, token: access_token }),
    });
    expect(response.status).toBe(200);
    expect(await agentWith(access_token)).toBeNull();
  });
});

describe("links an agent made", () => {
  const FILES = [
    { path: "site.json", content: JSON.stringify({ format: 1, name: "Trip" }) },
    { path: "index.html", content: "<h1>Hello</h1>" },
  ];
  async function withSite(owner: UserActor) {
    const site = await services.sites.create(owner, { name: "Trip" });
    await services.sites.commit(owner, site.id, { baseVersion: 0, changes: FILES, message: "one" });
    return site;
  }
  /** One link each way, as an agent holding `credential`. */
  async function links(siteId: string, credential: string) {
    const agent = await agentWith(credential);
    if (!agent) throw new Error("no agent");
    const input = { baseVersion: 1, mode: "merge", message: "late" } as const;
    const up = await services.transfer.createUpload(agent, siteId, input);
    const down = await services.transfer.createDownload(agent, siteId, { includeData: true });
    const last = (url: string) => url.split("/").at(-1) as string;
    return { up: last(up.url), down: last(down.url) };
  }
  const forbidden = { code: "forbidden" };

  test("stop when its key is revoked, even in the middle of an upload", async () => {
    const { owner } = await signInOwner();
    const site = await withSite(owner);
    const scopes = ["read", "write"] as ("read" | "write")[];
    const { key, connection } = await accounts.createApiKey(owner, {
      name: "x",
      scopes,
      siteIds: null,
    });
    const { up, down } = await links(site.id, key);
    const good = await services.transfer.sendDownload(down);
    expect(good.status).toBe(200);
    const archive = new Uint8Array(await good.arrayBuffer());

    await expect(
      services.transfer.receiveUpload(up, async () => {
        await accounts.revoke(owner, connection.id);
        return archive;
      }),
    ).rejects.toMatchObject(forbidden);
    const unread = async () => {
      throw new Error("the body was read");
    };
    await expect(services.transfer.receiveUpload(up, unread)).rejects.toMatchObject(forbidden);
    await expect(services.transfer.sendDownload(down)).rejects.toMatchObject(forbidden);
    expect((await services.sites.get(owner, site.id)).draftVersion).toBe(1);
  });

  test("stop when the client is allowed less, disconnected or its person removed", async () => {
    const { browser, owner } = await signInOwner();
    const { browser: hers, member } = await signInMember(owner);
    const site = await withSite(member);
    const { clientId, access_token } = await connect(hers);
    const first = await links(site.id, access_token);
    await allow(hers, await authorizePath(clientId), ["read"]);
    const unread = async () => new Uint8Array();
    await expect(services.transfer.receiveUpload(first.up, unread)).rejects.toMatchObject({
      details: { missingScope: "write" },
    });
    expect((await services.transfer.sendDownload(first.down)).status).toBe(200);

    const [connection] = await accounts.connections(member);
    await accounts.revoke(member, connection?.id as string);
    await allow(hers, await authorizePath(clientId));
    await expect(services.transfer.sendDownload(first.down)).rejects.toMatchObject(forbidden);

    const own = await services.transfer.createDownload(member, site.id, { includeData: true });
    await accounts.removeUser(owner, member.userId);
    await expect(
      services.transfer.sendDownload(own.url.split("/").at(-1) as string),
    ).rejects.toMatchObject(forbidden);
    expect(await browser.user()).toEqual(owner);
  });
});

describe("client registration", () => {
  const metadata = { redirect_uris: ["https://a.test/cb"], token_endpoint_auth_method: "none" };
  const from = (address: string) => {
    const browser = new Browser();
    browser.address = address;
    return browser.send("/oauth2/register", {
      method: "POST",
      body: JSON.stringify(metadata),
      headers: { "content-type": "application/json" },
    });
  };
  const clients = () =>
    all<{ client_id: string }>(ports.control, { sql: "SELECT * FROM auth_oauth_client" });

  test("counts one IPv6 network as one address, for registering and for the owner key", async () => {
    for (let i = 0; i < 100; i++)
      expect((await from(`2001:db8:1:1::${i.toString(16)}`)).ok).toBe(true);
    expect((await from("2001:db8:1:1:ffff::1")).status).toBe(429);
    expect((await from("2001:db8:1:2::1")).ok).toBe(true);
    expect((await from("198.51.100.9")).ok).toBe(true);

    const attacker = new Browser();
    for (let i = 0; i < 10; i++) {
      attacker.address = `2001:db8:1:1::${i}`;
      await attacker.post("/signin", [["key", `guess-${i}`]]);
    }
    attacker.address = "2001:db8:1:1:2::";
    expect((await attacker.post("/signin", ownerForm())).status).toBe(429);
  });

  test("forgets clients nobody allowed after a day, and keeps the others", async () => {
    const { browser } = await signInOwner();
    const { clientId } = await connect(browser);
    const idle = await register();
    setClock(DAY - MINUTE);
    const recent = await register();
    await Promise.all(deferred);
    expect((await clients()).map((row) => row.client_id)).toContain(idle);
    setClock(DAY + MINUTE);
    const last = await register();
    await Promise.all(deferred);
    const left = (await clients()).map((row) => row.client_id);
    expect(left.sort()).toEqual([clientId, recent, last].sort());
  });

  test("counts the day from the last disconnect", async () => {
    const { browser, owner } = await signInOwner();
    const { clientId } = await connect(browser);
    setClock(5 * DAY);
    const again = await signInOwner();
    const [connection] = await accounts.connections(owner);
    await accounts.revoke(owner, connection?.id as string);
    await register();
    await Promise.all(deferred);
    // The app still has its client id.
    const back = await allow(again.browser, await authorizePath(clientId));
    expect((await exchange(clientId, back.searchParams.get("code"))).status).toBe(200);

    const [next] = await accounts.connections(owner);
    await accounts.revoke(owner, next?.id as string);
    setClock(6 * DAY + MINUTE);
    const last = await register();
    await Promise.all(deferred);
    expect((await clients()).map((row) => row.client_id)).toEqual([last]);
  });

  test("keeps a few KB at most, and only what it uses", async () => {
    const big = await json("/oauth2/register", { ...metadata, client_name: "A".repeat(6000) });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ error: "invalid_client_metadata" });
    const token = await new Browser().send("/oauth2/token", {
      method: "POST",
      body: "x".repeat(200_000),
    });
    expect(token.status).toBe(413);
    expect(await token.json()).toMatchObject({ error: "invalid_request" });
    const extra = await json("/oauth2/register", {
      ...metadata,
      tos_uri: "https://a.test/tos",
      require_pkce: false,
    });
    expect(extra.ok).toBe(true);
    expect(await clients()).toMatchObject([{ tos: null, require_pkce: null }]);
  });

  test("refuses a jwks_uri, which the server would have to fetch", async () => {
    await setup({ appOrigin: "https://sites.example.com" });
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const response = await json("/oauth2/register", {
      ...metadata,
      token_endpoint_auth_method: "private_key_jwt",
      jwks_uri: "https://sites.example.com/healthz",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error_description: expect.stringContaining("jwks_uri"),
    });
    const jwks = { keys: [{ kty: "OKP", crv: "Ed25519", x: "AAAA", kid: "k", alg: "EdDSA" }] };
    const inline = await json("/oauth2/register", {
      ...metadata,
      token_endpoint_auth_method: "private_key_jwt",
      jwks,
    });
    expect(await inline.json()).toMatchObject({ jwks });
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("client metadata documents", () => {
  const CLIENT = "https://app.example.com/oauth/client.json";
  const document = {
    client_id: CLIENT,
    client_name: "Example App",
    redirect_uris: ["https://app.example.com/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    token_endpoint_auth_method: "none",
  };
  const redirect_uri = "https://app.example.com/callback";
  let fetched: string[];
  const serve = (respond: () => Response) => {
    fetched = [];
    return setup({}, async (request) => {
      fetched.push(request.url);
      return respond();
    });
  };

  test("identify the client by its host, fetched once and only for a signed-in person", async () => {
    await serve(() => Response.json(document));
    await new Browser().send(await authorizePath(CLIENT, { redirect_uri }));
    expect((await exchange(CLIENT, "nothing", { redirect_uri })).status).toBeGreaterThanOrEqual(
      400,
    );
    expect(fetched).toEqual([]);

    const { browser } = await signInOwner();
    const path = await authorizePath(CLIENT, { redirect_uri });
    const { html } = await askConsent(browser, path);
    expect(html).toContain("Example App");
    expect(html).toContain("published by <strong>app.example.com</strong>");
    const code = (await allow(browser, path)).searchParams.get("code");
    const { body } = await exchange(CLIENT, code, { redirect_uri });
    expect(await agentWith(body.access_token)).toMatchObject({ clientName: "Example App" });
    expect(fetched).toEqual([CLIENT]);
  });

  test("are not fetched from addresses that cannot be a public page", async () => {
    await serve(() => Response.json(document));
    const { browser } = await signInOwner();
    for (const url of [
      "https://127.0.0.1/client.json",
      "https://[::1]/client.json",
      "https://localhost/client.json",
      "https://db.internal/client.json",
      "https://intranet/client.json",
      "https://app.example.com:8443/client.json",
      "https://user@app.example.com/client.json",
      "https://app.example.com/",
      "http://app.example.com/client.json",
    ]) {
      const response = await browser.send(await authorizePath(url, { redirect_uri }));
      expect(location(response), url).toContain("/signin/error");
    }
    expect(fetched).toEqual([]);
  });

  test("are refused when they claim another id, redirect, or never end", async () => {
    const endless = () =>
      new Response(
        new ReadableStream({ pull: (stream) => stream.enqueue(new Uint8Array(4096).fill(32)) }),
      );
    for (const respond of [
      () => Response.json({ ...document, client_id: "https://other.example.com/client.json" }),
      () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }),
      endless,
    ]) {
      await serve(respond);
      const { browser } = await signInOwner();
      const response = await browser.send(await authorizePath(CLIENT, { redirect_uri }));
      expect(location(response)).toContain("/signin/error");
      expect(fetched).toEqual([CLIENT]);
    }
  });
});

describe("sign-in through an OpenID provider", () => {
  const ISSUER = "https://login.example.com";
  const oidc = {
    issuer: ISSUER,
    clientId: "sites",
    clientSecret: "provider-secret",
    label: "Example Login",
    allowedDomains: ["example.com"],
  };
  type Claims = Record<string, unknown>;

  // One for all tests, because better-auth keeps the provider's keys for a while.
  const keyPair = crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  ) as Promise<CryptoKeyPair>;

  /** A provider that signs in whoever `claims` describes. */
  async function provider(claims: Claims) {
    const keys = await keyPair;
    const jwk = {
      ...(await crypto.subtle.exportKey("jwk", keys.publicKey)),
      kid: "k",
      alg: "RS256",
    };
    let asked = new URLSearchParams();
    const part = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = request.url.slice(ISSUER.length);
      if (path === "/.well-known/openid-configuration")
        return Response.json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      if (path === "/jwks") return Response.json({ keys: [jwk] });
      if (path === "/token") {
        const form = new URLSearchParams(await request.text());
        const proof = await challengeFor(form.get("code_verifier") ?? "");
        if (proof !== asked.get("code_challenge")) return new Response(null, { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        const signed = `${part({ alg: "RS256", kid: "k" })}.${part({
          iss: ISSUER,
          aud: "sites",
          iat: now,
          exp: now + 300,
          nonce: asked.get("nonce"),
          ...claims,
        })}`;
        const signature = await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          keys.privateKey,
          new TextEncoder().encode(signed),
        );
        return Response.json({
          access_token: "provider-access-token",
          token_type: "Bearer",
          expires_in: 300,
          id_token: `${signed}.${base64url(signature)}`,
        });
      }
      throw new Error(`Unexpected request to ${request.url}`);
    });
    return async (browser = new Browser(), changeState = (state: string) => state) => {
      const start = new URL(location(await browser.send("/signin/oidc?return=/sites")));
      expect(start.origin).toBe(ISSUER);
      asked = start.searchParams;
      expect(asked.get("code_challenge_method")).toBe("S256");
      expect(asked.get("nonce")).toBeTruthy();
      const state = encodeURIComponent(changeState(asked.get("state") ?? ""));
      return { browser, response: await browser.send(`/callback/oidc?code=c&state=${state}`) };
    };
  }
  const mia = { sub: "1", email: "mia@example.com", email_verified: true, name: "Mia" };

  test("signs a verified person in, again as the same one, and keeps no provider tokens", async () => {
    await setup({ oidc });
    const signIn = await provider(mia);
    expect(await (await new Browser().send("/signin")).text()).toContain(
      "Continue with Example Login",
    );
    const { browser, response } = await signIn();
    expect(location(response)).toBe(`${APP}/sites`);
    const user = await browser.user();
    expect(user).toMatchObject({ email: "mia@example.com", name: "Mia", guest: false });
    expect(await (await signIn()).browser.user()).toEqual(user);
    const kept = await all(ports.control, { sql: "SELECT * FROM auth_account" });
    expect(kept).toHaveLength(1);
    expect(JSON.stringify(kept)).not.toContain("provider-access-token");
  });

  test.each<[string, Claims, string]>([
    ["an unverified address", { ...mia, email_verified: false }, "did not confirm"],
    ["another domain", { ...mia, email: "mia@evil.test" }, "cannot sign in"],
    ["a lookalike domain", { ...mia, email: "mia@notexample.com" }, "cannot sign in"],
  ])("refuses %s", async (_, claims, reason) => {
    await setup({ oidc });
    const { browser, response } = await (await provider(claims))();
    const page = await browser.send(location(response));
    expect(await page.text()).toContain(reason);
    expect(await browser.user()).toBeNull();
    expect(await accounts.findUserByEmail(claims.email as string)).toBeNull();
  });

  test("a site cannot plant the cookie that ties a sign-in to a browser", async () => {
    await setup({ oidc, appOrigin: "https://sites.example.com" });
    await provider(mia);
    const browser = new Browser();
    await browser.send("/signin/oidc?return=/");
    expect([...browser.cookies.keys()]).toEqual(["__Host-agent_sites_oauth_state"]);
    expect(browser.setCookies.join()).toMatch(/; Path=\/;.*; Secure/);
    expect(browser.setCookies.join()).not.toMatch(/Domain=/i);
  });

  test("refuses an ID token with the wrong nonce or audience, and a changed state", async () => {
    await setup({ oidc });
    for (const claims of [{ nonce: "another" }, { aud: "another" }]) {
      const { browser } = await (await provider({ ...mia, ...claims }))();
      expect(await browser.user()).toBeNull();
    }
    const { browser } = await (await provider(mia))(new Browser(), (state) => `${state}x`);
    expect(await browser.user()).toBeNull();
  });

  test("joins an account only when the provider verified the address", async () => {
    await setup({ oidc });
    const { owner } = await signInOwner();
    const claims = { ...mia, email: "olive@example.com" };
    const unverified = await (await provider({ ...claims, email_verified: false }))();
    expect(await unverified.browser.user()).toBeNull();
    const verified = await (await provider(claims))();
    expect((await verified.browser.user())?.userId).toBe(owner.userId);
  });

  test("invites do not sign anyone in, even those sent before it was turned on", async () => {
    const { owner } = await signInOwner();
    const { page } = await inviteTo(owner, "new@example.com");
    const link = (await accounts.signInLinkFor("new@example.com", page)) as string;
    ({ auth, accounts } = createAuth({
      ...{ ports, services, access: null },
      config: { ...config, oidc },
    }));
    expect(await accounts.signInLinkFor("new@example.com", page)).toBeNull();
    const browser = new Browser();
    await browser.post(new URL(link).pathname);
    expect(await browser.user()).toBeNull();
    expect(await accounts.findUserByEmail("new@example.com")).toBeNull();
  });
});

test("every field better-auth stores has a column", async () => {
  const server = createServer(ports, config, await authSecret(config));
  const snake = (name: string) => name.replace(/[A-Z]+/g, (letters) => `_${letters.toLowerCase()}`);
  for (const [model, { fields }] of Object.entries(getAuthTables(server.options))) {
    const name = `auth_${snake(model)}`;
    // Of a database after every step, so that a field is added with a new step and not to an old one.
    const columns = await all<{ name: string }>(ports.control, {
      sql: `SELECT name FROM pragma_table_info('${name}')`,
    });
    expect(
      columns.map((column) => column.name),
      name,
    ).toEqual(expect.arrayContaining(Object.keys(fields).map(snake)));
  }
});
