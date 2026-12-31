import { Effect } from "effect";
import { beforeEach, expect, it, vi } from "vitest";
import { Browser, type TestApp, testApp } from "./http-support.ts";

vi.mock("../src/mcp/index.ts", () => ({ handleMcp: () => Effect.sync(() => new Response("mcp")) }));
vi.mock("../src/console/index.tsx", () => ({
  handleConsole: () => Effect.sync(() => new Response("console")),
}));

let test: TestApp;
let get: (path: string, init?: RequestInit) => Promise<Response>;
beforeEach(async () => {
  test = await testApp();
  const browser = new Browser(test);
  get = (path, init) => browser.once(`${test.origin("trip")}${path}`, init);
});

it("finds a, a.html, a/index.html, then the fallback, and never site.json", async () => {
  test.addSite("trip", {}, { a: "1", "b.html": "2", "c/index.html": "3", "d e.html": "4" });
  const read = async (path: string) => (await get(path)).text();
  expect([await read("/a"), await read("/b"), await read("/c/"), await read("/d%20e")]).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  for (const path of ["/nope", "/site.json", "/constructor", "/%", "/_sites/nope", "/%5Fsites/me"])
    expect((await get(path)).status, path).toBe(404);
  test.addSite("trip", {}, {}, { fallback: "index.html" });
  expect((await get("/any/route")).status).toBe(200);
  expect(await read("/site.json")).toBe("<h1>Home</h1>");
});

it("redirects a folder to its slash, so that relative links in it work", async () => {
  const files = { "c/index.html": "folder", "d.html": "page", "d/index.html": "folder" };
  test.addSite("trip", {}, files, { fallback: "c/index.html" });
  const { status, headers } = await get("/c?day=2&x=%2F");
  expect([status, headers.get("location")]).toEqual([308, `${test.origin("trip")}/c/?day=2&x=%2F`]);
  const text = async (path: string) => (await get(path)).text();
  expect([await text("/c/"), await text("/d"), await text("/d/")]).toEqual([
    "folder",
    "page",
    "folder",
  ]);
  expect((await get("//evil.example")).headers.get("location") ?? "").not.toMatch(/^\/\//);
});

it("names content types with a charset and makes unknown ones download", async () => {
  test.addSite(
    "trip",
    {},
    { "a.CSS": "", "a.js": "", "a.svg": "", "a.exe": "", "a.html.bak": "", "a.constructor": "" },
  );
  const type = async (path: string) => (await get(path)).headers.get("content-type");
  expect(await type("/")).toBe("text/html; charset=utf-8");
  expect(await type("/a.CSS")).toBe("text/css; charset=utf-8");
  expect(await type("/a.js")).toBe("text/javascript; charset=utf-8");
  for (const path of ["/a.exe", "/a.html.bak", "/a.constructor"]) {
    const { headers } = await get(path);
    expect(headers.get("content-type")).toBe("application/octet-stream");
    expect(headers.get("content-disposition")).toBe("attachment");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  }
});

it("answers 304, HEAD, ranges and other methods", async () => {
  test.addSite("trip", {}, { "film.mp4": "0123456789" });
  const etag = (await get("/film.mp4")).headers.get("etag") as string;
  const cached = await get("/film.mp4", { headers: { "if-none-match": `"x", W/${etag}` } });
  expect([cached.status, await cached.text(), cached.headers.get("etag")]).toEqual([304, "", etag]);
  const head = await get("/film.mp4", { method: "HEAD" });
  expect([await head.text(), head.headers.get("content-length")]).toEqual(["", "10"]);

  const range = async (value: string, more = {}) => {
    const response = await get("/film.mp4", { headers: { range: value, ...more } });
    return [response.status, await response.text(), response.headers.get("content-range")];
  };
  expect(await range("bytes=2-4")).toEqual([206, "234", "bytes 2-4/10"]);
  expect(await range("bytes=7-")).toEqual([206, "789", "bytes 7-9/10"]);
  expect(await range("bytes=-3")).toEqual([206, "789", "bytes 7-9/10"]);
  expect(await range("bytes=8-99")).toEqual([206, "89", "bytes 8-9/10"]);
  expect(await range("bytes=10-")).toEqual([416, "", "bytes */10"]);
  expect((await range("bytes=2-4", { "if-range": '"old"' }))[0]).toBe(200);
  expect((await range("bytes=0-1,4-5"))[0]).toBe(200);
  const written = await get("/film.mp4", { method: "PUT", body: "x" });
  expect([written.status, written.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
});

it("sends the designed policy, with hosts that are both declared and approved", async () => {
  test.addSite("trip", {}, {}, { hosts: ["tile.example.org", "cdn.example.net"] });
  test.approved.add("tile.example.org").add("left-over.example.com");
  const { headers } = await get("/");
  expect(headers.get("content-security-policy")?.split("; ")).toEqual([
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://tile.example.org",
    "style-src 'self' 'unsafe-inline' https://tile.example.org",
    "img-src 'self' data: blob: https://tile.example.org",
    "font-src 'self' https://tile.example.org",
    "connect-src 'self' https://tile.example.org",
    "frame-ancestors 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "base-uri 'self'",
  ]);
  expect(headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(headers.get("x-robots-tag")).toBe("all");
});

it("refuses service workers and serves the client library", async () => {
  test.addSite("trip", {}, { "sw.js": "" });
  expect((await get("/sw.js", { headers: { "service-worker": "script" } })).status).toBe(403);
  const client = await get("/_sites/client.js");
  expect(client.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(await client.text()).toContain("export{");
});

it("escapes what it shows on its own pages", async () => {
  test.addSite("trip");
  const text = await (await get("/_sites/report?path=/%3Cimg%20src=x%3E")).text();
  expect(text).toContain("&lt;img src=x&gt;");
  expect(text).not.toContain("<img");
});
