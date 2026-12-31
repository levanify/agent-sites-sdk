import { beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "../src/db/sql.ts";
import { actor } from "./crowd.ts";
import { Browser, httpsConfig, post, type TestApp, testApp } from "./http-support.ts";
import { all } from "./promises.ts";

const APP = httpsConfig.appOrigin;
let test: TestApp;
let browser: Browser;
beforeEach(async () => {
  test = await testApp();
  browser = new Browser(test);
});

describe("opening a private site", () => {
  it("goes through the console once and lands on the page asked for", async () => {
    const site = test.addSite("trip", { visibility: "private" }, { "day.html": "Day 2" });
    test.addMember(site, "ann", "viewer");
    const url = `${test.origin("trip")}/day?n=2`;

    const signedOut = await browser.open(url);
    expect(browser.visited.at(-1)).toMatch(
      /^https:\/\/app\.example\.com\/access\/signin\?return=%2Fopen%2Ftrip%3F/,
    );
    expect(await signedOut.text()).not.toContain("Day 2");

    browser.signInToConsole(test.cookieOf("ann"));
    expect(await (await browser.open(url)).text()).toBe("Day 2");
    expect(browser.visited.at(-1)).toBe(url);
    const jar = browser.cookies.get("trip.example-sites.com");
    expect([...(jar?.keys() ?? [])]).toContain("__Host-site_session");
    expect([...(jar?.keys() ?? [])]).not.toContain("console");
    const session = browser.visited.find((visited) =>
      visited.includes("/_sites/session"),
    ) as string;
    // The code is spent.
    expect((await browser.once(session)).status).toBe(400);
  });

  it("sets a session cookie that scripts and sibling sites cannot touch", async () => {
    const site = test.addSite("trip", { visibility: "private" });
    test.addMember(site, "ann", "viewer");
    browser.signInToConsole(test.cookieOf("ann"));
    const fetch = vi.spyOn(test.app, "fetch");
    await browser.open(`${test.origin("trip")}/`);
    const cookies = (await Promise.all(fetch.mock.results.map((r) => r.value as Promise<Response>)))
      .flatMap((response) => response.headers.getSetCookie())
      .filter((cookie) => cookie.startsWith("__Host-site_session="));
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/Path=\/; HttpOnly; SameSite=Lax; Secure$/);
    expect(cookies[0]).not.toMatch(/Domain/i);
  });

  it("uses a plain cookie name over http in development", async () => {
    test = await testApp({
      ...httpsConfig,
      appOrigin: "http://localhost:8787",
      sitesHost: "localhost:8787",
    });
    browser = new Browser(test);
    test.addMember(test.addSite("trip", { visibility: "private" }), "ann", "viewer");
    browser.signInToConsole(test.cookieOf("ann"));
    expect((await browser.open("http://trip.localhost:8787/")).status).toBe(200);
    expect(browser.cookies.get("trip.localhost:8787")?.has("site_session")).toBe(true);
  });

  it("refuses strangers, and drops a removed member at once", async () => {
    const site = test.addSite("trip", { visibility: "private" });
    test.addMember(site, "ann", "viewer");
    browser.signInToConsole(test.cookieOf("bob"));
    expect((await browser.open(`${test.origin("trip")}/`)).status).toBe(404);
    expect(browser.visited.at(-1)).toContain(`${APP}/open/`);

    const ann = new Browser(test);
    ann.signInToConsole(test.cookieOf("ann"));
    expect((await ann.open(`${test.origin("trip")}/`)).status).toBe(200);
    test.removeMember(site, "ann");
    expect((await ann.open(`${test.origin("trip")}/`)).status).toBe(403);
    expect((await ann.once(`${test.origin("trip")}/_sites/data/stops`)).status).toBe(403);
  });

  it("answers alike for a private site and for no site, whatever a stranger asks", async () => {
    test.addSite("trip", { visibility: "private" });
    test.addSite("unpublished", { visibility: "private", liveVersion: null });
    const answer = async (slug: string, path: string, init: RequestInit = {}, user?: string) => {
      const visitor = new Browser(test);
      if (user) visitor.signInToConsole(test.cookieOf(user));
      const headers = new Headers(init.headers);
      if (init.method === "POST") headers.set("origin", test.origin(slug));
      const url = `${test.origin(slug)}${path}`;
      const first = await visitor.once(url, { ...init, headers });
      const last = user ? await visitor.open(url, { ...init, headers }) : first;
      const seen = [
        first.status,
        [...first.headers],
        await first.clone().text(),
        last.status,
        last === first ? "" : await last.text(),
        ...visitor.visited,
      ];
      expect(JSON.stringify(seen)).not.toContain("site_trip");
      return JSON.stringify(seen)
        .replaceAll(slug.replace("--draft", ""), "SLUG")
        .replace(/state_\w+/g, "STATE");
    };
    const requests: [string, RequestInit?][] = [
      ["/"],
      ["/day?n=2"],
      ["/", { method: "HEAD" }],
      ["/", { method: "POST" }],
      ["/a.png", { headers: { "sec-fetch-mode": "no-cors" } }],
      ["/sw.js", { headers: { "service-worker": "script" } }],
      ["/", { headers: { cookie: "__Host-site_session=session_guess" } }],
      ...[
        ...["client.js", "me", "data", "data/stops", "report", "version", "else"],
        ...["signin?return=/day", "session?code=c&state=s", "signout"],
      ].flatMap((path): [string, RequestInit?][] => [
        [`/_sites/${path}`],
        [`/_sites/${path}`, { method: "POST" }],
      ]),
    ];
    for (const [path, init] of requests)
      for (const draft of ["", "--draft"])
        for (const user of [undefined, "bob"]) {
          const what = `${init?.method ?? "GET"} ${path} ${draft} ${user}`;
          const none = await answer(`nope${draft}`, path, init, user);
          expect(await answer(`trip${draft}`, path, init, user), what).toBe(none);
          expect(await answer(`unpublished${draft}`, path, init, user), what).toBe(none);
        }

    browser.signInToConsole(test.cookieOf("bob"));
    const refused = await browser.open(`${test.origin("nope")}/`);
    expect(refused.status).toBe(404);
    expect(await refused.text()).toContain("does not exist, or it has not been shared with you");
  });

  it("answers scripts and images with 401, not a redirect to another origin", async () => {
    test.addSite("trip", { visibility: "private" });
    const image = await browser.once(`${test.origin("trip")}/a.png`, {
      headers: { "sec-fetch-mode": "no-cors" },
    });
    expect(image.status).toBe(401);
    const data = await browser.once(`${test.origin("trip")}/_sites/data/stops`);
    expect(data.status).toBe(401);
    expect(await data.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("does not sign a browser in with a code it did not ask for", async () => {
    const site = test.addSite("trip", { visibility: "private" });
    test.addMember(site, "mallory", "viewer");
    const mallory = await actor(test.people, test.personOf("mallory").id);
    const code = await test.services.sessions.createCode(mallory, site.id);
    const link = `${test.origin("trip")}/_sites/session?code=${code}&state=state_guess&return=/`;
    const visit = async () => {
      const victim = await browser.once(link);
      expect(victim.status).toBe(400);
      expect(victim.headers.getSetCookie()).toEqual([]);
    };
    await visit();
    // Nor in the middle of signing in by itself.
    await browser.once(`${test.origin("trip")}/_sites/signin?return=/`);
    const { host } = new URL(link);
    expect(browser.cookies.get(host)?.has("__Host-site_signin")).toBe(true);
    await visit();
  });

  it("never lets `return` leave the origin", async () => {
    const site = test.addSite("trip", { visibility: "private" });
    test.addMember(site, "ann", "viewer");
    browser.signInToConsole(test.cookieOf("ann"));
    const hostile = [
      "//evil.example",
      "/\\evil.example",
      "https://evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "/.//evil.example",
      "evil.example",
    ];
    for (const value of hostile) {
      const from = browser.visited.length;
      const encoded = encodeURIComponent(value);
      await browser.open(`${test.origin("trip")}/_sites/signin?return=${encoded}`);
      await browser.open(`${APP}/open/${site.id}?return=${encoded}`);
      const hosts = new Set(browser.visited.slice(from).map((url) => new URL(url).host));
      expect([...hosts].sort()).toEqual(["app.example.com", "trip.example-sites.com"]);
    }
  });
});

describe("who sees what", () => {
  it("lets anyone read a public site with no redirect and no cookie", async () => {
    test.addSite("trip");
    const response = await browser.once(`${test.origin("trip")}/`);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("cache-control")).toBe("public, no-cache");
    expect(await (await browser.once(`${test.origin("trip")}/_sites/me`)).json()).toEqual({
      signedIn: false,
      name: null,
      role: null,
    });
  });

  it("asks before telling a public site who a stranger is", async () => {
    const site = test.addSite("trip");
    browser.signInToConsole(test.cookieOf("bob"));
    const asked = await browser.open(`${test.origin("trip")}/_sites/signin?return=/`);
    const address = browser.visited.at(-1) as string;
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain("Continue to The trip site?");
    expect(browser.cookies.get("trip.example-sites.com")?.has("__Host-site_session")).toBe(false);
    // Another site cannot press the button.
    const forged = await browser.once(address, post("", { origin: test.origin("evil") }));
    expect(forged.status).toBe(403);

    await browser.open(address, post("", { origin: APP }));
    const me = await browser.once(`${test.origin("trip")}/_sites/me`);
    expect(await me.json()).toEqual({ signedIn: true, name: "Bob", role: null });

    // Members are known to the site already.
    test.addMember(site, "ann", "viewer");
    const ann = new Browser(test);
    ann.signInToConsole(test.cookieOf("ann"));
    await ann.open(`${test.origin("trip")}/_sites/signin`);
    const known = await ann.once(`${test.origin("trip")}/_sites/me`);
    expect(await known.json()).toMatchObject({ role: "viewer" });
  });

  it("opens an organization site to anyone signed in, and tells a public one nothing more", async () => {
    test.addSite("wiki", { visibility: "organization" });
    browser.signInToConsole(test.cookieOf("bob"));
    expect((await browser.open(`${test.origin("wiki")}/`)).status).toBe(200);
    const page = await browser.once(`${test.origin("wiki")}/`);
    expect(page.headers.get("cache-control")).toBe("private, no-cache");
    expect(page.headers.get("x-robots-tag")).toBe("noindex");
    // Sibling sites are same-site, so our cookie goes along with their <script src>.
    expect(page.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("keeps people from outside its organization out of an organization site", async () => {
    const site = test.addSite("wiki", { visibility: "organization" });
    const gus = test.personOf("gus");
    test.people.leave(gus.id, test.acme);
    browser.signInToConsole(gus.cookie);
    const url = `${test.origin("wiki")}/`;
    expect((await browser.open(url)).status).toBe(404);
    site.shares.push({ principal: `person:${gus.id}`, role: "viewer" });
    expect((await browser.open(url)).status).toBe(200);
  });

  it("closes a public site the moment its organization stops allowing that", async () => {
    test.addSite("trip");
    const url = `${test.origin("trip")}/`;
    expect((await browser.once(url)).status).toBe(200);
    test.people.setRules(test.acme, { sharePublicly: false });
    expect((await browser.once(url)).status).toBe(303);
    expect((await browser.once(`${url}_sites/data/stops`)).status).toBe(401);
  });

  it("ends an open site when somebody leaves, is removed or signs out everywhere", async () => {
    const site = test.addSite("trip", { visibility: "private" });
    const url = `${test.origin("trip")}/`;
    for (const [name, end] of [
      ["ann", (id: string) => test.people.leave(id, test.acme)],
      ["bob", (id: string) => test.people.remove(id)],
    ] as const) {
      test.addMember(site, name, "viewer");
      browser = new Browser(test);
      browser.signInToConsole(test.cookieOf(name));
      expect((await browser.open(url)).status).toBe(200);
      end(test.personOf(name).id);
      expect((await browser.once(`${url}_sites/data/stops`)).ok).toBe(false);
      expect((await browser.once(url)).status).not.toBe(200);
    }
    test.addMember(site, "eve", "viewer");
    browser = new Browser(test);
    browser.signInToConsole(test.cookieOf("eve"));
    expect((await browser.open(url)).status).toBe(200);
    const identity = await test.people.identity(test.personOf("eve").id);
    vi.spyOn(test.people, "identity").mockResolvedValue(
      identity && { ...identity, signedOutAt: "2027-01-15T09:00:00.000Z" },
    );
    expect((await browser.once(url)).status).toBe(303);
  });

  it("serves the draft to editors only, on its own origin and session", async () => {
    const site = test.addSite("trip", { liveVersion: null });
    test.addMember(site, "eve", "editor");
    test.addMember(site, "ann", "viewer");
    const draft = test.origin("trip--draft");
    const eve = new Browser(test);
    eve.signInToConsole(test.cookieOf("eve"));
    const response = await eve.open(`${draft}/`);
    expect([response.status, response.headers.get("x-robots-tag")]).toEqual([200, "noindex"]);
    expect(eve.cookies.has("trip.example-sites.com")).toBe(false);
    const live = await eve.once(`${test.origin("trip")}/`);
    expect([live.status, await live.text()]).toEqual([
      404,
      expect.stringContaining("Not published yet"),
    ]);

    const ann = new Browser(test);
    ann.signInToConsole(test.cookieOf("ann"));
    expect((await ann.open(`${draft}/`)).status).toBe(404);
    test.addMember(site, "eve", "viewer");
    expect((await eve.open(`${draft}/`)).status).toBe(403);
  });

  it("signs out only by a POST from the site itself", async () => {
    test.addMember(test.addSite("trip"), "ann", "viewer");
    browser.signInToConsole(test.cookieOf("ann"));
    const site = test.origin("trip");
    await browser.open(`${site}/_sites/signin`);
    expect((await browser.once(`${site}/_sites/signout`)).status).toBe(405);
    const forged = await browser.once(
      `${site}/_sites/signout`,
      post("", { origin: "https://evil.example" }),
    );
    expect(forged.status).toBe(403);
    expect(await (await browser.once(`${site}/_sites/me`)).json()).toMatchObject({
      signedIn: true,
    });
    await browser.once(`${site}/_sites/signout`, post("", { origin: site }));
    expect(await all(test.ports.control, sql`SELECT * FROM site_sessions`)).toEqual([]);
    const me = await browser.once(`${site}/_sites/me`);
    expect(await me.json()).toMatchObject({ signedIn: false });
  });

  it("takes reports with a capped reason, and not from other origins", async () => {
    test.addSite("trip");
    const url = `${test.origin("trip")}/_sites/report?path=/pay`;
    expect(await (await browser.once(url)).text()).toContain("trip.example-sites.com/pay");
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const body = `reason=${"a".repeat(900)}`;
    await browser.once(url, post(body, { ...form, origin: "https://evil.example" }));
    expect(test.recorded).toEqual([]);
    // Five from one address, twenty for the site.
    for (let i = 0; i < 30; i++)
      await new Browser(test, `203.0.113.${i % 3}`).once(
        url,
        post(body, { ...form, origin: test.origin("trip") }),
      );
    expect(test.recorded).toHaveLength(15);
    for (let i = 0; i < 9; i++)
      await new Browser(test, `198.51.100.${i}`).once(
        url,
        post(body, { ...form, origin: test.origin("trip") }),
      );
    expect(test.recorded).toHaveLength(20);
    expect(test.recorded[0]?.slice(2)).toEqual([
      "reported",
      { reason: "a".repeat(500), path: "/pay" },
    ]);
    test.addSite("mine", { visibility: "private" });
    expect((await browser.once(`${test.origin("mine")}/_sites/report`)).status).not.toBe(200);
  });
});
