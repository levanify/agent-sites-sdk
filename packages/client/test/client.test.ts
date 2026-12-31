import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as contracts from "../../core/src/contracts.ts";
import { Browser, type TestApp, testApp } from "../../core/test/http-support.ts";
import { GENERATED, generate } from "../build.ts";
import type * as Client from "../src/client.ts";
import { CLIENT_JS } from "../src/index.ts";

vi.mock("../../core/src/mcp/index.ts", () => ({
  handleMcp: () => Effect.sync(() => new Response("mcp")),
}));
vi.mock("../../core/src/console/index.tsx", () => ({
  handleConsole: () => Effect.sync(() => new Response("console")),
}));

// The library repeats these types because pages have no packages. They must stay the same.
type Same<A, B> = [A, B] extends [B, A] ? true : false;
true satisfies Same<Client.Query, contracts.Query>;
true satisfies Same<Client.Write["op"], contracts.Write["op"]>;

const realSetTimeout = setTimeout;
let test: TestApp;
let browser: Browser;
let page: EventTarget & { hidden: boolean };
let requests: string[];
let underWay: number;
let offline: boolean;
let client: typeof Client;
let loads = 0;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  test = await testApp();
  test.addSite("trip");
  browser = new Browser(test);
  requests = [];
  underWay = 0;
  offline = false;
  page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    requests.push(`${init.method ?? "GET"} ${path}`);
    if (offline) throw new TypeError("fetch failed");
    const origin = test.origin("trip");
    const headers = new Headers(init.headers);
    if (init.method === "POST") headers.set("origin", origin);
    underWay++;
    return browser.once(origin + path, { ...init, headers }).finally(() => underWay--);
  });
  // What browsers get, not the source. The comment makes each import a fresh module.
  client = await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(`${CLIENT_JS}//${loads++}`)}`
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Waits until no request has been under way for a few turns. Only the library's timers are fake. */
async function settle() {
  for (let quiet = 0; quiet < 5; quiet = underWay ? 0 : quiet + 1)
    await new Promise((resolve) => realSetTimeout(resolve, 5));
}
/** Moves the clock by `ms`, then settles. Returns the requests made since the last call. */
async function pass(ms: number): Promise<string[]> {
  vi.advanceTimersByTime(ms);
  await settle();
  return requests.splice(0);
}
const REVISION = "GET /_sites/data/stops?revision";
const LIST = expect.stringContaining("GET /_sites/data/stops?q=");

it("is built from the current source", () => {
  expect(readFileSync(GENERATED, "utf8")).toBe(generate());
});

it("creates, reads, changes and removes documents", async () => {
  const stops = client.collection<{ title: string; done?: boolean }>("stops");
  const made = await stops.create({ title: "Summer Palace" }, { id: "palace" });
  expect(made).toMatchObject({ id: "palace", rev: 1, mine: true, by: { origin: "visitor" } });
  expect((await stops.update("palace", { done: true }, { rev: 1 })).data).toEqual({
    title: "Summer Palace",
    done: true,
  });
  expect((await stops.replace("palace", { title: "Temple" })).data).toEqual({ title: "Temple" });
  expect((await stops.upsert("hutong", { title: "Hutong" })).rev).toBe(1);
  expect((await stops.get("palace")).data.title).toBe("Temple");
  expect(await stops.remove("palace")).toBeUndefined();
  expect(await stops.list({ where: { title: "Hutong" }, orderBy: "title" })).toMatchObject({
    documents: [{ id: "hutong" }],
    nextCursor: null,
    total: 1,
  });
  const both = await client.batch([
    { op: "delete", collection: "stops", id: "hutong" },
    { op: "create", collection: "stops", id: "wall", data: {} },
  ]);
  expect(both.map((document) => document?.id ?? null)).toEqual([null, "wall"]);
});

it("a change on top of an old revision never overwrites what somebody else wrote", async () => {
  const stops = client.collection<{ title: string }>("stops");
  const { id, rev } = await stops.create({ title: "Mine" });
  await stops.update(id, { title: "Theirs" });
  for (const late of [
    () => stops.update(id, { title: "Late" }, { rev }),
    () => stops.replace(id, { title: "Late" }, { rev }),
    () => stops.remove(id, { rev }),
  ])
    await expect(late()).rejects.toMatchObject({ code: "conflict" });
  expect((await stops.get(id)).data).toEqual({ title: "Theirs" });
});

it("throws SiteDataError with the server's code and message", async () => {
  const stops = client.collection("stops");
  await expect(stops.get("nope")).rejects.toMatchObject({
    name: "SiteDataError",
    code: "not_found",
    message: "There is no such document.",
  });
  await expect(stops.list({ limit: -1 })).rejects.toBeInstanceOf(client.SiteDataError);
  offline = true;
  await expect(stops.get("nope")).rejects.toMatchObject({ code: "offline" });
});

it("asks who is there once, and again only after a failure", async () => {
  offline = true;
  await expect(client.me()).rejects.toMatchObject({ code: "offline" });
  offline = false;
  requests.length = 0;
  expect(await client.me()).toEqual({ signedIn: false, name: null, role: null });
  await client.me();
  expect(requests).toEqual(["GET /_sites/me"]);
});

it("watch polls the revision and lists again only when it changed", async () => {
  const pages: number[] = [];
  const stops = client.collection("stops");
  const watch = stops.watch({ orderBy: "time" }, ({ total }) => pages.push(total));
  expect(await pass(0)).toEqual([REVISION, LIST]);
  expect(await pass(4_000)).toEqual([REVISION]);
  expect(await pass(3_900)).toEqual([]);

  // Someone else writes: seen at the next poll.
  await new Browser(test).once(`${test.origin("trip")}/_sites/data`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: test.origin("trip") },
    body: JSON.stringify({ writes: [{ op: "create", collection: "stops", data: {} }] }),
  });
  expect(await pass(100)).toEqual([REVISION, LIST]);
  // Our own write: seen at once.
  await stops.create({});
  expect(await pass(0)).toEqual(["POST /_sites/data", REVISION, LIST]);
  expect(pages).toEqual([0, 1, 2]);

  watch.stop();
  await stops.create({});
  window.dispatchEvent(new Event("focus"));
  expect(await pass(60_000)).toEqual(["POST /_sites/data"]);
  expect(pages).toEqual([0, 1, 2]);
});

it("watch rests while the tab is hidden and refreshes when it is back", async () => {
  client.collection("stops").watch({}, () => {});
  await pass(0);
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(await pass(60_000)).toEqual([]);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(await pass(0)).toEqual([REVISION]);
  window.dispatchEvent(new Event("focus"));
  expect(await pass(0)).toEqual([REVISION]);
});

it("watch backs off while the server fails, says so, and recovers", async () => {
  const errors: string[] = [];
  const pages: number[] = [];
  offline = true;
  client.collection("stops").watch(
    {},
    ({ total }) => pages.push(total),
    ({ code }) => errors.push(code),
  );
  expect(await pass(0)).toHaveLength(1);
  expect(await pass(4_000)).toHaveLength(0);
  expect(await pass(4_000)).toHaveLength(1);
  expect(await pass(15_000)).toHaveLength(0);
  expect(await pass(1_000)).toHaveLength(1);
  expect(errors).toEqual(["offline", "offline", "offline"]);
  offline = false;
  window.dispatchEvent(new Event("focus"));
  expect(await pass(0)).toEqual([REVISION, LIST]);
  expect(await pass(4_000)).toEqual([REVISION]);
  expect(pages).toEqual([0]);
});
