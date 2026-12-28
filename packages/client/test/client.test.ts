import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as contracts from "../../core/src/contracts.ts";
import { Browser, type TestApp, testApp } from "../../core/test/http-support.ts";
import { GENERATED, generate } from "../build.ts";
import type * as Client from "../src/client.ts";
import { CLIENT_JS } from "../src/index.ts";

vi.mock("../../core/src/mcp/index.ts", () => ({ handleMcp: async () => new Response("mcp") }));
vi.mock("../../core/src/console/index.tsx", () => ({
  handleConsole: async () => new Response("console"),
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
    const answer = browser.once(origin + path, { ...init, headers });
    // This one is meant to stay open.
    if (path.includes("?since="))
      return Promise.race([
        answer,
        new Promise<never>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
        ),
      ]);
    underWay++;
    return answer.finally(() => underWay--);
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
const ASK = expect.stringContaining("GET /_sites/data?since=");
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

/** Another visitor adds a document. */
const someoneWrites = () =>
  new Browser(test).once(`${test.origin("trip")}/_sites/data`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: test.origin("trip") },
    body: JSON.stringify({ writes: [{ op: "create", collection: "stops", data: {} }] }),
  });

it("watch shows a change by someone else at once, and asks nothing while nothing changes", async () => {
  const pages: number[] = [];
  const stops = client.collection("stops");
  const watch = stops.watch({ orderBy: "time" }, ({ total }) => pages.push(total));
  expect(await pass(0)).toEqual([ASK, LIST]);
  expect(await pass(1_000)).toEqual([ASK]);
  expect(await pass(20_000)).toEqual([]);

  await someoneWrites();
  expect(await pass(0)).toEqual([LIST]);
  // A second change right after it waits a moment, so a busy collection does not flood anybody.
  await someoneWrites();
  await someoneWrites();
  expect(await pass(900)).toEqual([]);
  expect(await pass(100)).toEqual([ASK, LIST]);
  // Our own write is seen at once all the same.
  await stops.create({});
  expect(await pass(0)).toEqual(["POST /_sites/data", ASK, LIST]);
  expect(pages).toEqual([0, 1, 3, 4]);

  watch.stop();
  await stops.create({});
  window.dispatchEvent(new Event("focus"));
  expect(await pass(60_000)).toEqual(["POST /_sites/data"]);
  expect(pages).toEqual([0, 1, 3, 4]);
});

it("asks again when the server had nothing to say", async () => {
  client.collection("stops").watch({}, () => {});
  await pass(0);
  await pass(1_000);
  expect(await pass(25_000)).toEqual([]);
  expect(await pass(1_000)).toEqual([ASK]);
});

it("many watches share one request, and one that starts later gets its page", async () => {
  const seen: string[] = [];
  const watch = (name: string, as = name) =>
    client.collection(name).watch(
      {},
      () => seen.push(as),
      ({ code }) => seen.push(`${as} ${code}`),
    );
  watch("stops");
  watch("stops", "the same");
  watch("nowhere");
  expect((await pass(0)).filter((request) => request.includes("since"))).toHaveLength(1);
  expect(seen.sort()).toEqual(["nowhere not_found", "stops", "the same"]);
  watch("stops", "later");
  await pass(0);
  expect(seen).toContain("later");
});

it("watch rests while the tab is hidden and catches up when it is back", async () => {
  const pages: number[] = [];
  client.collection("stops").watch({}, ({ total }) => pages.push(total));
  await pass(0);
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  await someoneWrites();
  expect(await pass(60_000)).toEqual([]);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(await pass(0)).toEqual([ASK, LIST]);
  expect(pages).toEqual([0, 1]);
  window.dispatchEvent(new Event("focus"));
  expect(await pass(0)).toEqual([ASK]);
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
  expect(await pass(0)).toEqual([ASK, LIST]);
  expect(await pass(1_000)).toEqual([ASK]);
  expect(pages).toEqual([0]);
});
