/**
 * The exact HTML of every page, in `pages/`. A page that should look different changes its file there:
 * `vitest run packages/core/test/pages.test.ts -u`, then read what git shows.
 */
import { expect, test } from "vitest";
import { handleConsole } from "../src/console/index.tsx";
import { STYLES } from "../src/console/styles.ts";
import type { Services } from "../src/contracts.ts";
import { type Fixture, fixture, type Scenario } from "./console-fixture.ts";
import { Browser, post, type TestApp, testApp } from "./http-support.ts";
import { testConfig } from "./support.ts";

const APP = testConfig.appOrigin;
const HOSTILE = `"><script>alert('1')</script>&amp; é 🙂`;

/** Without what is new each time, and with the style sheet named instead of repeated. */
const steady = (html: string) =>
  html
    .replaceAll(/nonce="[^"]+"/g, 'nonce="N"')
    .replace(STYLES, "[styles.ts]")
    .replaceAll(/err_[\w-]+/g, "err_R");

async function matches(name: string, response: Response, status: number) {
  expect(response.status).toBe(status);
  await expect(`${steady(await response.text())}\n`).toMatchFileSnapshot(`pages/${name}.txt`);
}

test.each<[name: string, path: string, scenario?: Scenario, status?: number]>([
  ["door", "/", "signed-out"],
  ["first-agent", "/", "empty"],
  ["first-agent-key", "/connect", "me"],
  ["sites", "/"],
  ["sites-member", "/?done=trashed", "member"],
  ["connect", "/connect"],
  ["site", "/sites/site_trip"],
  ["site-alone", "/sites/site_trip?done=secret", "me"],
  ["site-draft", "/sites/site_rota?done=imported"],
  ["site-editor", "/sites/site_books?done=nonsense"],
  ["site-viewer", "/sites/site_viewer"],
  ["site-refresh-failed", "/sites/site_trip?done=refresh-failed"],
  ["data", "/sites/site_trip/data/stops"],
  ["data-older", "/sites/site_trip/data/stops?cursor=a%26b"],
  ["reports", "/reports"],
  ["reports-member", "/reports", "member", 403],
  ["trash", "/trash"],
  ["trash-empty", "/trash", "empty"],
  ["import", "/import"],
  ["no-page", "/nothing", "full", 404],
  ["no-site", "/sites/nothing", "full", 404],
  ["no-data", "/sites/site_trip/data/nothing", "full", 404],
])("the console page %s", async (name, path, scenario = "full", status = 200) => {
  const { context } = fixture(scenario);
  await matches(name, await handleConsole(context, new Request(APP + path)), status);
});

/** The same server, where every name and text that a stranger can choose tries to be HTML. */
function hostile(): Fixture {
  const made = fixture();
  const { sites, data, sources } = made.context.services as Services;
  const list = sites.list;
  const get = sites.get;
  const renamed = <T extends { name: string }>(site: T): T => ({ ...site, name: HOSTILE });
  sites.list = async (...args) => (await list(...args)).map(renamed);
  sites.get = async (...args) => renamed(await get(...args));
  const history = sites.history;
  sites.history = async (...args) =>
    (await history(...args)).map((entry) => ({
      ...entry,
      message: HOSTILE,
      by: { ...entry.by, label: HOSTILE, id: "user:somebody" },
    }));
  const reports = sites.reports;
  sites.reports = async (...args) =>
    (await reports(...args)).map((entry) => ({
      ...entry,
      detail: { reason: HOSTILE, path: HOSTILE },
      site: { ...entry.site, name: HOSTILE },
    }));
  const query = data.query;
  data.query = async (...args) => {
    const found = await query(...args);
    const documents = found.documents.map((each) => ({
      ...each,
      id: HOSTILE,
      data: { [HOSTILE]: HOSTILE, list: [HOSTILE, 1], nested: { [HOSTILE]: null } },
    }));
    return { ...found, documents, nextCursor: HOSTILE };
  };
  const status = sources.status;
  sources.status = async (...args) =>
    (await status(...args)).map((each) => ({ ...each, message: HOSTILE }));
  return made;
}

test.each([
  ["hostile-sites", "/"],
  ["hostile-site", "/sites/site_trip"],
  ["hostile-data", "/sites/site_trip/data/stops"],
  ["hostile-reports", "/reports"],
])("the console page %s", async (name, path) => {
  const response = await handleConsole(hostile().context, new Request(APP + path));
  const html = await response.clone().text();
  expect(html).not.toContain("<script>alert");
  await matches(name, response, 200);
});

test("the page after a form that was refused", async () => {
  const { context } = fixture();
  const body = new URLSearchParams({ do: "rename", name: "New", slug: "taken" });
  const request = new Request(`${APP}/sites/site_trip`, {
    ...{ method: "POST", headers: { origin: APP }, body },
  });
  await matches("form-refused", await handleConsole(context, request), 409);
});

test("the pages on the address of a site, and between it and the console", async () => {
  const server = await testApp();
  const visit = async (
    name: string,
    status: number,
    url: string,
    init: RequestInit = {},
    browser = new Browser(server),
  ) => matches(name, await browser.once(url, init), status);
  const member = (name: string) => {
    const browser = new Browser(server);
    browser.signInToConsole(server.cookieOf(name));
    return browser;
  };
  const signedIn = async (test: TestApp, name: string, slug: string) => {
    const browser = member(name);
    await browser.open(`${test.origin(slug)}/_sites/signin?return=/`);
    return browser;
  };
  server.addSite("fair", { name: HOSTILE });
  const site = server.addSite("quiet", { visibility: "private" });
  server.addSite("new", { visibility: "private", liveVersion: null });
  server.addSite("none", { visibility: "private", liveVersion: null, draftVersion: 0 });
  const [fair, quiet] = [server.origin("fair"), server.origin("quiet")];
  const form = { "content-type": "application/x-www-form-urlencoded", origin: fair };

  await visit("host-unknown", 404, "http://elsewhere.example/");
  await visit("site-no-file", 404, `${fair}/nothing.html`);
  await visit("site-report", 200, `${fair}/_sites/report?path=/${encodeURIComponent(HOSTILE)}`);
  await visit("site-reported", 200, `${fair}/_sites/report`, post("reason=Bad", form));
  await visit("site-signed-out", 200, `${fair}/_sites/signout`, post("", form));
  await visit("site-foreign-form", 403, `${fair}/_sites/signout`, post("", {}));
  await visit("site-link-expired", 400, `${quiet}/_sites/session?return=/a%3Fb&code=x&state=y`);
  await visit("site-asks-sign-in", 401, `${quiet}/a.css?b=%22`, {
    headers: { "sec-fetch-mode": "no-cors" },
  });
  await visit(
    "site-not-published",
    404,
    server.origin("new"),
    {},
    await signedIn(server, "owner", "new"),
  );
  await visit(
    "site-empty-draft",
    404,
    server.origin("none--draft"),
    {},
    await signedIn(server, "owner", "none--draft"),
  );
  await visit(
    "open-refused",
    404,
    `${server.config.appOrigin}/open/quiet?state=s`,
    {},
    member("stranger"),
  );
  await visit(
    "open-asks",
    200,
    `${server.config.appOrigin}/open/fair?state=s`,
    {},
    member("stranger"),
  );

  server.addMember(site, "guest", "viewer");
  const guest = await signedIn(server, "guest", "quiet");
  server.removeMember(site, "guest");
  await visit("site-no-access", 403, `${quiet}/`, {}, guest);
});
