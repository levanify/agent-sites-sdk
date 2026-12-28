import { beforeEach, expect, it } from "vitest";
import type { DataContext, Write } from "../src/contracts.ts";
import { ann, bob, manifest, setup } from "./sites-support.ts";

let server: Awaited<ReturnType<typeof setup>>;
let requests: { url: string; headers: Headers; body: Sent }[];
let answer: () => Response | Promise<Response>;
let deferred: Promise<unknown>[];

interface Sent {
  text: string;
  changes: { key: string; change: string; id: string; document: { data: object } | null }[];
}

const HOST = "hooks.example.com";
const tell = { url: `https://${HOST}/in`, collection: "replies" };
const site = (webhooks: object) =>
  manifest({
    collections: { replies: { access: { create: "anyone" } }, other: {} },
    webhooks,
  });

beforeEach(async () => {
  server = await setup();
  requests = [];
  deferred = [];
  answer = () => new Response("ok");
  server.ports.defer = (work) => void deferred.push(work);
  server.ports.outbound = async (request) => {
    const { url, headers } = request;
    requests.push({ url, headers, body: (await request.json()) as Sent });
    return answer();
  };
});

async function published(webhooks: object, allow = true) {
  const { id } = await server.newSite();
  await change(id, webhooks);
  if (allow) await server.sites.setHostApproval(ann, id, HOST, true);
  return id;
}
async function change(id: string, webhooks: object) {
  const { sites } = server;
  const { draftVersion } = await sites.get(ann, id);
  const changes = [{ path: "site.json", content: site(webhooks) }];
  await sites.commit(ann, id, { baseVersion: draftVersion, changes, message: "" });
  await sites.publish(ann, id, draftVersion + 1);
}
async function write(id: string, ...writes: Write[]) {
  server.later(1 / 60_000);
  const { services } = server.context;
  const version = await services.sites.unchecked.version(id, 2);
  const ctx: DataContext = {
    ...{ siteId: id, manifest: version.manifest, membership: null, address: "a" },
    actor: { kind: "visitor", visitorId: "v" },
  };
  const written = await services.data.write({ ...ctx, actor: ann, membership: "owner" }, writes);
  await settled();
  return written;
}
const settled = async () => {
  while (deferred.length) await deferred.shift();
};
const reply = (id: string, data = {}): Write => ({ op: "create", collection: "replies", id, data });
const status = async (id: string) =>
  (await server.context.services.webhooks.status(ann, id))[0] as NonNullable<unknown>;
const tick = () => server.context.services.webhooks.sendDue();

it("sends new documents of its collection, and nothing else", async () => {
  const id = await published({ kitchen: tell });
  await write(id, reply("r1", { name: "Bob <!channel>" }), {
    ...reply("x"),
    collection: "other",
  });
  await write(id, { op: "update", collection: "replies", id: "r1", data: { seats: 2 } });
  expect(requests).toHaveLength(1);
  const [{ url, headers, body }] = requests as [(typeof requests)[0]];
  expect(url).toBe(`https://${HOST}/in`);
  expect(headers.get("content-type")).toBe("application/json");
  expect(body).toMatchObject({
    webhook: "kitchen",
    site: { id, name: "Beijing trip" },
    collection: "replies",
    changes: [{ change: "create", id: "r1", document: { data: { name: "Bob <!channel>" } } }],
  });
  // Chat services show this line, so a visitor must not be able to write in it.
  expect(body.text).toMatch(/^Beijing trip: 1 added in replies\. http/);
  expect(await status(id)).toMatchObject({ state: "ok", message: "Sent 1 change.", unsent: 0 });
  expect(await tick()).toBe(0);
});

it("tells apart what happened to a document, upserts too", async () => {
  const id = await published({ all: { ...tell, on: ["create", "update", "delete"] } });
  const upsert: Write = { op: "upsert", collection: "replies", id: "r1", data: { a: 1 } };
  await write(id, upsert);
  server.later(1);
  await write(id, upsert);
  await write(id, { op: "delete", collection: "replies", id: "r1" });
  expect(requests.map(({ body }) => body.changes[0]?.change)).toEqual([
    "create",
    "update",
    "delete",
  ]);
  expect(requests.at(-1)?.body.changes[0]?.document).toBeNull();
});

it("sends nothing until the owner allows the host, then what gathered meanwhile", async () => {
  const id = await published({ kitchen: tell }, false);
  await write(id, reply("r1"));
  await write(id, reply("r2"));
  expect(requests).toEqual([]);
  expect(await status(id)).toMatchObject({ state: "waiting", unsent: 2 });

  await server.sites.setHostApproval(ann, id, HOST, true);
  expect(await tick()).toBe(1);
  expect(requests.map(({ body }) => body.changes.map((change) => change.id))).toEqual([
    ["r1", "r2"],
  ]);

  await server.sites.setHostApproval(ann, id, HOST, false);
  await write(id, reply("r3"));
  expect(requests).toHaveLength(1);
});

it("fills secrets into the address and headers, for their own host only", async () => {
  const id = await published({
    kitchen: {
      ...tell,
      url: `https://${HOST}/in/{{secret:HOOK_KEY}}`,
      headers: { authorization: "Bearer {{secret:TOKEN}}" },
    },
  });
  const { sources } = server.context.services;
  await write(id, reply("r1"));
  expect(await status(id)).toMatchObject({ state: "waiting" });
  await sources.setSecret(ann, id, { name: "HOOK_KEY", host: HOST, value: "key-12345678" });
  await sources.setSecret(ann, id, {
    name: "TOKEN",
    host: "other.example.com",
    value: "tok-12345678",
  });
  await tick();
  expect(requests).toEqual([]);
  expect(await status(id)).toMatchObject({ state: "failed" });

  await sources.setSecret(ann, id, { name: "TOKEN", host: HOST, value: "tok-12345678" });
  await tick();
  expect(requests[0]?.url).toBe(`https://${HOST}/in/key-12345678`);
  expect(requests[0]?.headers.get("authorization")).toBe("Bearer tok-12345678");
  expect(JSON.stringify(await status(id))).not.toContain("12345678");
});

it("tries again later and later while the service fails, and gives up after three days", async () => {
  const id = await published({ kitchen: tell });
  answer = () => new Response("secret details", { status: 500 });
  await write(id, reply("r1"));
  expect(await status(id)).toMatchObject({
    state: "failed",
    message: `${HOST} answered with status 500.`,
    unsent: 1,
  });
  // A new change does not jump the queue.
  await write(id, reply("r2"));
  expect(requests).toHaveLength(1);
  let minutes = 0;
  const tried: number[] = [];
  while (minutes < 40) {
    server.later(1);
    minutes++;
    if (await tick()) tried.push(minutes);
  }
  expect(tried).toEqual([1, 3, 7, 15, 31]);

  answer = () => new Response("ok");
  server.later(60);
  await tick();
  expect(requests.at(-1)?.body.changes.map((change) => change.id)).toEqual(["r1", "r2"]);
  expect(new Set(requests.map(({ body }) => body.changes[0]?.key)).size).toBe(1);

  answer = () => Promise.reject(new Error("no route"));
  await write(id, reply("r3"));
  server.later(4 * 24 * 60);
  await tick();
  expect(await status(id)).toMatchObject({
    state: "failed",
    message: "Gave up on 1 change that could not be sent in time.",
    unsent: 0,
  });
});

it("changes made while one request is under way go together in the next", async () => {
  const id = await published({ kitchen: tell });
  let release = () => {};
  answer = () => new Promise((resolve) => (release = () => resolve(new Response("ok"))));
  const { services } = server.context;
  const first = services.webhooks.changed(id, [
    { collection: "replies", id: "a", change: "create" },
  ]);
  await expect.poll(() => requests.length).toBe(1);
  for (const each of ["b", "c"])
    await services.webhooks.changed(id, [{ collection: "replies", id: each, change: "create" }]);
  answer = () => new Response("ok");
  release();
  await first;
  await tick();
  expect(requests.map(({ body }) => body.changes.length)).toEqual([1, 2]);
});

it("follows the live version, and ends with the site", async () => {
  const id = await published({ kitchen: tell });
  answer = () => new Response("", { status: 503 });
  await write(id, reply("r1"));
  await change(id, {});
  server.later(5);
  expect(await tick()).toBe(0);
  await write(id, reply("r2"));
  expect(requests).toHaveLength(1);
  expect(await server.context.services.webhooks.status(ann, id)).toEqual([]);
});

it("only an owner allows a host, only one that site.json names, and only editors see the state", async () => {
  const id = await published({ kitchen: tell }, false);
  await server.share(id, bob, "editor");
  await expect(server.sites.setHostApproval(bob, id, HOST, true)).rejects.toThrow();
  await expect(server.sites.setHostApproval(ann, id, "evil.example.com", true)).rejects.toThrow(
    "does not use the host",
  );
  await expect(server.context.services.webhooks.status(bob, id)).resolves.toHaveLength(1);
  const published2 = await server.sites.publish(ann, id, 2);
  expect(published2.hostsAwaitingApproval).toEqual([HOST]);
});
