/** The same paths as http.test.ts, with every real service behind them. */

import type { Pretend } from "@agent-access/client/testing";
import { beforeEach, expect, it, vi } from "vitest";
import type { Scope, UserActor } from "../src/contracts.ts";
import { createPlatform, type Platform } from "../src/platform.ts";
import { actor as actorOf, crowd } from "./crowd.ts";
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
let people: Pretend;
const newBrowser = (address?: string) =>
  new Browser({ app: { fetch: platform.fetch }, config: httpsConfig }, address);

beforeEach(async () => {
  ports = await testPorts();
  const world = crowd(httpsConfig);
  people = world.people;
  platform = createPlatform(ports, httpsConfig, people);
  owner = newBrowser();
  owner.signInToConsole(world.ann.cookie);
  actor = await actorOf(people, world.ann.id);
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
    name: "ann",
    role: "owner",
  });
  expect((await owner.once(`${site.origin}/days`)).status).toBe(308);

  const stranger = newBrowser();
  expect(await (await stranger.open(`${site.origin}/`)).text()).not.toContain("Live");
  expect(new URL(stranger.visited.at(-1) as string).pathname).toBe("/access/signin");

  await platform.services.sites.trash(actor, site.id);
  expect((await owner.open(`${site.origin}/`)).status).toBe(404);
});

it("lets visitors of a public site write under its rules and limits, and report it", async () => {
  const site = await publish("trip");
  await platform.services.sites.share(actor, site.id, {
    principal: "everyone",
    role: "viewer",
  });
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
  const { transfer } = platform.services;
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

  const key = people.allow(actor.userId, { name: "CLI", scopes: ["read", "write"] });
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

it("Agent Access hears once of each import by an agent, however it ends", async () => {
  const site = await publish("trip");
  const { url } = await platform.services.transfer.createDownload(actor, site.id, {
    includeData: true,
  });
  const archive = await (await newBrowser().once(url)).arrayBuffer();
  const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
  const send = async (body: BodyInit, scopes: Scope[] = ["read", "write"]) => {
    people.actions.length = 0;
    const authorization = `Bearer ${people.allow(actor.userId, { name: "CLI", scopes })}`;
    const traceparent = `00-${trace}-00f067aa0ba902b7-01`;
    const headers = { authorization, traceparent };
    return newBrowser().once(`${APP}/transfer/import?name=Secret`, {
      ...{ method: "POST", body, headers },
    });
  };

  const { id } = (await (await send(archive)).json()) as { id: string };
  expect(people.actions).toHaveLength(1);
  expect(people.actions[0]).toMatchObject({
    ...{ action: "import_site", outcome: "ok", item: id, trace, ms: expect.any(Number) },
    person: actor.userId,
  });
  expect(JSON.stringify(people.actions)).not.toContain("Secret");

  expect((await send(archive, ["read"])).status).toBe(403);
  expect(people.actions).toMatchObject([{ action: "import_site", outcome: "refused" }]);
  expect((await send("no archive")).status).toBe(400);
  expect(people.actions).toMatchObject([{ action: "import_site", outcome: "refused" }]);

  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  const { batch } = ports.control;
  ports.control.batch = async () => {
    throw new Error("disk full");
  };
  expect((await send(archive)).status).toBe(500);
  ports.control.batch = batch;
  quiet.mockRestore();
  expect(people.actions).toMatchObject([{ action: "import_site", outcome: "unconfirmed" }]);

  // A stranger is no agent.
  people.actions.length = 0;
  await newBrowser().once(`${APP}/transfer/import`, { method: "POST", body: archive });
  expect(people.actions).toEqual([]);
});
