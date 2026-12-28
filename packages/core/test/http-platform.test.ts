/** The same paths as http.test.ts, with every real service behind them. */
import { beforeEach, expect, it } from "vitest";
import type { AccountsService, UserActor } from "../src/contracts.ts";
import { createPlatform, type Platform } from "../src/platform.ts";
import { Browser, httpsConfig } from "./http-support.ts";
import { type TestPorts, testPorts } from "./support.ts";

const APP = httpsConfig.appOrigin;
const manifest = {
  format: 1,
  name: "Trip",
  collections: {
    stops: { access: { read: "anyone", create: "anyone", update: "author", delete: "author" } },
  },
};
const files = (home: string) => [
  { path: "site.json", content: JSON.stringify(manifest) },
  { path: "index.html", content: home },
  { path: "days/index.html", content: "Days" },
];

let ports: TestPorts;
let platform: Platform;
let owner: Browser;
let actor: UserActor;
const newBrowser = (address?: string) =>
  new Browser({ app: { fetch: platform.fetch }, config: httpsConfig }, address);

beforeEach(async () => {
  ports = await testPorts();
  // The sign-in library reads the real clock.
  ports.clock = new Date();
  platform = createPlatform(ports, httpsConfig);
  owner = newBrowser();
  const form = { key: httpsConfig.ownerKey, name: "Olga", email: "olga@example.com", return: "/" };
  const signedIn = await owner.open(`${APP}/signin`, {
    method: "POST",
    body: new URLSearchParams(form),
    headers: { origin: APP },
  });
  expect(signedIn.status).toBe(200);
  const cookie = [...(owner.cookies.get("app.example.com") ?? [])]
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  const user = await platform.services.auth.currentUser(new Request(APP, { headers: { cookie } }));
  if (!user) throw new Error("The owner is not signed in");
  actor = user;
});

async function publish(slug: string, home = "<h1>Live</h1>") {
  const { sites } = platform.services;
  const site = await sites.create(actor, { name: "Trip", slug });
  const { number } = await sites.commit(actor, site.id, {
    baseVersion: site.draftVersion,
    changes: files(home),
    message: "First",
    replaceAll: true,
  });
  await sites.publish(actor, site.id, number);
  return { id: site.id, version: number, origin: new URL(site.url).origin };
}
const write = (origin: string, writes: unknown[]) => ({
  method: "POST",
  body: JSON.stringify({ writes }),
  headers: { "content-type": "application/json", origin },
});

it("opens a private site and its draft through the console session, until access ends", async () => {
  const site = await publish("trip");
  await platform.services.sites.commit(actor, site.id, {
    baseVersion: site.version,
    changes: [{ path: "index.html", content: "<h1>Draft</h1>" }],
    message: "Second",
  });
  const draft = site.origin.replace("trip.", "trip--draft.");
  expect(await (await owner.open(`${site.origin}/`)).text()).toBe("<h1>Live</h1>");
  expect(await (await owner.open(`${draft}/`)).text()).toBe("<h1>Draft</h1>");
  expect(await (await owner.once(`${site.origin}/_sites/me`)).json()).toEqual({
    signedIn: true,
    name: "Olga",
    role: "owner",
  });
  expect((await owner.once(`${site.origin}/days`)).status).toBe(308);

  const stranger = newBrowser();
  expect(await (await stranger.open(`${site.origin}/`)).text()).not.toContain("Live");
  expect(new URL(stranger.visited.at(-1) as string).pathname).toBe("/signin");

  await platform.services.sites.trash(actor, site.id);
  expect((await owner.open(`${site.origin}/`)).status).toBe(404);
});

it("answers an open page once something changes, with what its reader may know", async () => {
  const site = await publish("trip");
  await platform.services.sites.setVisibility(actor, site.id, "public");
  const data = `${site.origin}/_sites/data`;
  const since = (known: unknown, browser = newBrowser()) =>
    browser.once(`${data}?since=${encodeURIComponent(JSON.stringify(known))}`);
  // Never heard of anything: answered at once. Null: not theirs to read, or not there.
  expect(await (await since({ stops: -1, secrets: -1 })).json()).toEqual({
    revisions: { stops: 0, secrets: null },
  });

  const waiting = since({ stops: 0, secrets: null });
  const create = { op: "create", collection: "stops", data: { day: 2 } };
  await newBrowser().once(data, write(site.origin, [create]));
  const { revisions } = (await (await waiting).json()) as { revisions: Record<string, number> };
  expect(revisions).toEqual({ stops: expect.any(Number), secrets: null });
  expect(revisions.stops).toBeGreaterThan(0);

  for (const wrong of [
    "x",
    { stops: "1" },
    Object.fromEntries(
      Array(51)
        .fill(0)
        .map((_, i) => [`c${i}`, 0]),
    ),
  ])
    expect((await since(wrong)).status).toBe(400);
  await platform.services.sites.setVisibility(actor, site.id, "private");
  expect((await since({ stops: revisions.stops })).status).toBe(401);
  expect((await since({ stops: revisions.stops }, owner)).status).not.toBe(200);
});

it("lets visitors of a public site write under its rules and limits, and report it", async () => {
  const site = await publish("trip");
  await platform.services.sites.setVisibility(actor, site.id, "public");
  const data = `${site.origin}/_sites/data`;
  const create = (id?: string) => ({ op: "create", collection: "stops", id, data: { day: 2 } });
  const ann = newBrowser("203.0.113.1");
  const bob = newBrowser("203.0.113.2");
  expect((await ann.once(data, write(site.origin, [create("palace")]))).status).toBe(200);

  const update = { op: "update", collection: "stops", id: "palace", data: { day: 3 } };
  expect((await bob.once(data, write(site.origin, [update]))).ok).toBe(false);
  expect((await ann.once(data, write(site.origin, [update]))).status).toBe(200);
  const query = encodeURIComponent(JSON.stringify({ where: { day: 3 } }));
  const page = await (await bob.once(`${data}/stops?q=${query}`)).json();
  expect(page).toMatchObject({
    total: 1,
    documents: [{ id: "palace", rev: 2, mine: false, by: { origin: "visitor", label: null } }],
  });
  expect(await (await bob.once(`${data}/stops?revision`)).json()).toEqual({
    revision: expect.any(Number),
  });

  const thirty = Array.from({ length: 30 }, () => create());
  const statuses = [];
  for (let i = 0; i < 5; i++)
    statuses.push((await newBrowser("203.0.113.3").once(data, write(site.origin, thirty))).status);
  expect(statuses).toEqual([200, 200, 200, 200, 429]);

  await bob.once(`${site.origin}/_sites/report?path=/days/`, {
    method: "POST",
    body: new URLSearchParams({ reason: "Looks like a bank" }),
    headers: { origin: site.origin },
  });
  expect(await platform.services.sites.reports(actor)).toMatchObject([
    { detail: { reason: "Looks like a bank", path: "/days/" }, site: { id: site.id } },
  ]);
});

it("moves a site out and in again over the transfer links", async () => {
  const site = await publish("trip");
  const { accounts, transfer } = platform.services;
  const link = await transfer.createDownload(actor, site.id, { includeData: false });
  const archive = new Uint8Array(await (await newBrowser().once(link.url)).arrayBuffer());

  const upload = await transfer.createUpload(actor, site.id, {
    baseVersion: site.version,
    mode: "replace",
    message: "Same again",
  });
  const put = { method: "PUT", body: archive };
  expect(await (await newBrowser().once(upload.url, put)).json()).toEqual({
    version: site.version + 1,
    files: 3,
  });
  expect((await newBrowser().once(upload.url, put)).ok).toBe(false);

  const { key } = await (accounts as AccountsService).createApiKey(actor, {
    name: "CLI",
    scopes: ["read", "write"],
    siteIds: null,
  });
  const url = `${APP}/transfer/import?name=Copy`;
  expect((await newBrowser().once(url, { method: "POST", body: archive })).status).toBe(401);
  const imported = await newBrowser().once(url, {
    method: "POST",
    body: archive,
    headers: { authorization: `Bearer ${key}` },
  });
  expect(imported.status).toBe(201);
  expect(await imported.json()).toMatchObject({
    name: "Copy",
    visibility: "private",
    role: "owner",
  });
});

it("serves a site at a domain once its DNS proves whose it is, sign-in included", async () => {
  const { sites } = platform.services;
  const site = await publish("trip");
  const domain = "https://www.trip.example.org";
  const HOST = "www.trip.example.org";
  const prove = async (id: string) => {
    const record = (await sites.domains(actor, id)).find(({ host }) => host === HOST)?.record;
    if (!record) throw new Error("The domain was not added.");
    ports.dns.set(record.name, ["something else", record.value]);
  };
  const certificate = async (name: string, from = "http://10.0.0.7") =>
    (await platform.fetch(new Request(`${from}/_sites/domain-check?domain=${name}`))).status;

  await sites.addDomain(actor, site.id, "HTTPS://WWW.Trip.example.org/some/page");
  await expect(sites.checkDomain(actor, site.id, HOST)).rejects.toThrow("There is no TXT record");
  expect((await owner.open(`${domain}/`)).status).toBe(404);
  expect(await certificate(HOST)).toBe(404);

  await prove(site.id);
  await sites.checkDomain(actor, site.id, HOST);
  expect([await certificate(HOST), await certificate("trip.example-sites.com")]).toEqual([
    200, 404,
  ]);
  expect(await certificate("trip")).toBe(404);
  // Whoever sets up the proxy may as well give the console's address.
  expect(await certificate(HOST, APP)).toBe(200);
  expect(await certificate("unknown.example.org", APP)).toBe(404);

  // A private site sends to the console and back to the domain, not to its usual address.
  const page = await owner.open(`${domain}/days/?x=1`);
  expect(await page.text()).toBe("Days");
  expect(new URL(owner.visited.at(-1) as string).href).toBe(`${domain}/days/?x=1`);
  expect(await (await owner.once(`${domain}/_sites/me`)).json()).toMatchObject({ role: "owner" });
  expect(await (await newBrowser().open(`${domain}/`)).text()).not.toContain("Live");

  // Pages there write to their own origin only.
  await sites.setVisibility(actor, site.id, "public");
  const create = { op: "create", collection: "stops", data: { day: 2 } };
  const post = (origin: string) =>
    newBrowser().once(`${domain}/_sites/data`, write(origin, [create]));
  expect([(await post(domain)).status, (await post(site.origin)).status]).toEqual([200, 403]);

  // Whoever the DNS names now has it, and only they.
  const other = await publish("other", "Other");
  await sites.addDomain(actor, other.id, HOST);
  expect(await (await newBrowser().open(`${domain}/`)).text()).toBe("<h1>Live</h1>");
  await prove(other.id);
  await sites.checkDomain(actor, other.id, HOST);
  expect(await (await newBrowser().open(`${domain}/`)).text()).not.toContain("Live");
  expect(await sites.domains(actor, site.id)).toEqual([]);

  await sites.trash(actor, other.id);
  expect((await newBrowser().open(`${domain}/`)).status).toBe(404);
  await sites.restore(actor, other.id);
  await sites.removeDomain(actor, other.id, HOST);
  expect((await newBrowser().open(`${domain}/`)).status).toBe(404);
});

it("refuses domains that are not somebody's own", async () => {
  const { sites } = platform.services;
  const site = await publish("trip");
  for (const wrong of [
    "example.com", // The console is at app.example.com.
    "app.example.com",
    "example-sites.com",
    "other.example-sites.com",
    "localhost",
    "10.0.0.7",
    "intranet",
    "",
    "a b.example.org",
  ])
    await expect(sites.addDomain(actor, site.id, wrong), wrong).rejects.toThrow();
  const agent = { ...actor, kind: "agent", scopes: ["read", "write", "publish"], siteIds: null };
  await expect(
    sites.addDomain(agent as never, site.id, "www.trip.example.org"),
  ).rejects.toMatchObject({ code: "forbidden" });
  await sites.addDomain(actor, site.id, "münchen.example.org");
  expect((await sites.domains(actor, site.id)).map(({ host }) => host)).toEqual([
    "xn--mnchen-3ya.example.org",
  ]);
});
