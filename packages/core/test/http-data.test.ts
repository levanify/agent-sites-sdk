import { Effect } from "effect";
import { beforeEach, expect, it, vi } from "vitest";
import type { Document, Site } from "../src/contracts.ts";
import { Browser, type TestApp, testApp } from "./http-support.ts";
import { jsonOf } from "./support.ts";

vi.mock("../src/mcp/index.ts", () => ({ handleMcp: () => Effect.sync(() => new Response("mcp")) }));
vi.mock("../src/console/index.tsx", () => ({
  handleConsole: () => Effect.sync(() => new Response("console")),
}));

let test: TestApp;
let site: Site;
let origin: string;
beforeEach(async () => {
  test = await testApp();
  site = test.addSite("trip");
  origin = test.origin("trip");
});

/** What a page gets to see of a document. */
type Shown = Pick<Document, "mine" | "by">;

const write = (writes: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  body: JSON.stringify({ writes }),
  headers: {
    "content-type": "application/json",
    origin,
    "sec-fetch-site": "same-origin",
    ...headers,
  },
});
const create = (id?: string) => ({ op: "create", collection: "stops", id, data: { day: 1 } });

async function member(userId: string, role: "editor" | "viewer") {
  test.addMember(site, userId, role);
  const browser = new Browser(test);
  browser.signInToConsole(test.cookieOf(userId));
  await browser.open(`${origin}/_sites/signin`);
  return browser;
}

it("gives a visitor an id at the first write, and only its hash is stored", async () => {
  const browser = new Browser(test);
  const list = async (from: Browser) =>
    jsonOf<{ documents: Shown[] }>(from.once(`${origin}/_sites/data/stops`));
  await list(browser);
  expect(browser.cookies.get("trip.example-sites.com")?.size).toBe(0);
  const response = await browser.once(`${origin}/_sites/data`, write([create("a")]));
  const [cookie] = response.headers.getSetCookie();
  expect(cookie).toMatch(
    /^__Host-site_visitor=visitor_\w{40}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=/,
  );
  const again = await browser.once(`${origin}/_sites/data`, write([create("b")]));
  expect(again.headers.getSetCookie()).toEqual([]);

  const documents = (await list(browser)).documents;
  expect(documents.map((d) => d.mine)).toEqual([true, true]);
  expect((await list(new Browser(test))).documents[0]?.mine).toBe(false);
  const token = /visitor_\w{40}/.exec(cookie as string)?.[0].slice("visitor_".length) as string;
  expect(JSON.stringify(test.contexts.map((ctx) => ctx.actor))).not.toContain(token);
});

it("shows pages who wrote something only when the reader is a member", async () => {
  const ann = await member("ann", "editor");
  const made = await jsonOf<{ documents: Shown[] }>(
    ann.once(`${origin}/_sites/data`, write([create("a")])),
  );
  expect(made.documents[0]?.by).toEqual({ origin: "member", label: "Ann" });
  const seen = await jsonOf<Shown>(new Browser(test).once(`${origin}/_sites/data/stops/a`));
  expect(seen.by).toEqual({ origin: "member", label: null });
  expect(JSON.stringify(seen)).not.toContain("ann");
});

it("passes the real membership and the manifest of the host it is on", async () => {
  const eve = await member("eve", "editor");
  await eve.once(`${origin}/_sites/data/stops`);
  await eve.open(`${test.origin("trip--draft")}/`);
  await eve.once(`${test.origin("trip--draft")}/_sites/data/stops`);
  await new Browser(test).once(`${origin}/_sites/data/stops`);
  expect(test.contexts.map(({ membership, manifest }) => [membership, manifest.name])).toEqual([
    ["editor", "live"],
    ["editor", "draft"],
    [null, "live"],
  ]);
});

it("refuses writes that a page of this site did not send", async () => {
  const ann = await member("ann", "editor");
  const attempts: Record<string, string>[] = [
    { origin: test.origin("evil") },
    { origin: test.origin("trip--draft") },
    { origin: "null" },
    { origin: "" },
    { "sec-fetch-site": "same-site" },
    { "content-type": "text/plain" },
    { "content-type": "application/x-www-form-urlencoded" },
  ];
  for (const headers of attempts) {
    const { status } = await ann.once(`${origin}/_sites/data`, write([create("a")], headers));
    expect([400, 403], JSON.stringify(headers)).toContain(status);
  }
  expect(test.contexts).toEqual([]);
});

it("explains bad input", async () => {
  const browser = new Browser(test);
  const problem = async (path: string, init?: RequestInit) => {
    const response = await browser.once(`${origin}/_sites/data${path}`, init);
    return [response.status, (await jsonOf<{ error: unknown }>(response)).error];
  };
  expect(await problem("/stops?q={")).toEqual([
    400,
    { code: "invalid", message: "The query is not valid JSON." },
  ]);
  expect(await problem(`/stops?q=${encodeURIComponent('{"direction":"up"}')}`)).toEqual([
    400,
    { code: "invalid", message: expect.stringContaining("The query at direction:") },
  ]);
  expect((await problem("", write([])))[0]).toBe(400);
  expect((await problem("", write([{ op: "drop", collection: "stops" }])))[0]).toBe(400);
  expect((await problem("", write(Array.from({ length: 101 }, () => create()))))[0]).toBe(400);
  expect((await problem("/a/b/c"))[0]).toBe(404);
  expect((await problem("/%/b"))[0]).toBe(400);
  await browser.once(`${origin}/_sites/data`, write([create("a")]));
  const conflict = { op: "update", collection: "stops", id: "a", data: {}, rev: 7 };
  expect(await problem("", write([conflict]))).toEqual([
    409,
    { code: "conflict", message: "Someone changed it first.", currentRev: 1 },
  ]);
  const huge = { ...create("big"), data: { text: "x".repeat(6 * 1024 * 1024) } };
  expect(await problem("", write([huge]))).toEqual([
    413,
    expect.objectContaining({ code: "limit" }),
  ]);
});

const batchOf30 = Array.from({ length: 30 }, () => create());
const send30 = async (from: Browser) =>
  (await from.once(`${origin}/_sites/data`, write(batchOf30))).status;

it("caps writes by people without a role for each visitor and for the site, not for members", async () => {
  const ann = await member("ann", "editor");
  const visitor = new Browser(test, "203.0.113.1");
  expect([await send30(visitor), await send30(visitor), await send30(visitor)]).toEqual([
    200, 200, 429,
  ]);
  // 600 for the site: 60 so far, then 18 more people with 30 each.
  for (let i = 0; i < 18; i++)
    expect(await send30(new Browser(test, `198.51.100.${i}`)), String(i)).toBe(200);
  expect(await send30(new Browser(test, "192.0.2.1"))).toBe(429);
  for (let i = 0; i < 5; i++) expect(await send30(ann)).toBe(200);
  const refused = await visitor.once(`${origin}/_sites/data`, write(batchOf30));
  expect(refused.headers.get("retry-after")).toBe("60");
  expect(await refused.json()).toMatchObject({ error: { code: "too_many" } });
  test.ports.clock = new Date(test.ports.clock.getTime() + 61_000);
  expect(await send30(visitor)).toBe(200);
});

it("caps one address however often it clears its cookies, and leaves the rest to others", async () => {
  const fresh = (address?: string) => send30(new Browser(test, address));
  for (let i = 0; i < 4; i++) expect(await fresh("203.0.113.1")).toBe(200);
  // More refusals than the site's whole allowance: they must not count against it.
  for (let i = 0; i < 25; i++) expect(await fresh("203.0.113.1")).toBe(429);
  expect(await fresh("203.0.113.2")).toBe(200);
  // One IPv6 network is one sender, and an IPv4 address written as IPv6 is still that address.
  for (const last of ["1", "2:3", "ffff:0:0:9", "a"])
    expect(await fresh(`2001:db8::${last}`)).toBe(200);
  expect(await fresh("2001:0DB8:0:0:1:2:3:4")).toBe(429);
  expect(await fresh("2001:db8:0:1::1")).toBe(200);
  expect(await fresh("::ffff:203.0.113.1")).toBe(429);
  expect(await fresh("::ffff:203.0.113.3")).toBe(200);

  const [stored] = await test.ports
    .siteData(site.id)
    .batch([{ sql: "SELECT * FROM write_limits" }]);
  expect(JSON.stringify(stored?.rows)).not.toMatch(/203\.0|2001:/);
});

it("counts requests without an address together", async () => {
  for (let i = 0; i < 4; i++) expect(await send30(new Browser(test))).toBe(200);
  expect(await send30(new Browser(test))).toBe(429);
  expect(await send30(new Browser(test, "203.0.113.9"))).toBe(200);
});
