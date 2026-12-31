import { LIMITS } from "@agent-sites/format";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { roleIn } from "../src/actors.ts";
import { refuse } from "../src/errors.ts";
import { readBody } from "../src/http/respond.ts";
import { Browser, httpsConfig, post, type TestApp, testApp } from "./http-support.ts";
import { jsonOf } from "./support.ts";

vi.mock("../src/mcp/index.ts", () => ({ handleMcp: () => Effect.sync(() => new Response("mcp")) }));
vi.mock("../src/console/index.tsx", () => ({
  handleConsole: (request: Request) =>
    request.method === "POST"
      ? Effect.map(
          readBody(() => request.text()),
          (body) => new Response(String(body.length)),
        )
      : Effect.sync(() => new Response("console")),
}));

const APP = httpsConfig.appOrigin;
let test: TestApp;
let browser: Browser;
beforeEach(async () => {
  test = await testApp();
  browser = new Browser(test);
});

/** A body that never says how long it is, as a hostile sender would. */
const stream = (megabytes: number) => {
  let left = megabytes;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left-- > 0) controller.enqueue(new Uint8Array(1024 * 1024));
      else controller.close();
    },
  });
};

describe("the app origin", () => {
  it("tells hosts apart, and answers health checks on any of them", async () => {
    test.addSite("trip");
    expect(await (await browser.once(`${APP}/`)).text()).toBe("console");
    expect(await (await browser.once(`${APP}/mcp`)).text()).toBe("mcp");
    expect(await (await browser.once(`${test.origin("trip")}/`)).text()).toBe("<h1>Home</h1>");
    for (const url of [
      "https://evil.example/",
      "https://a.b.example-sites.com/",
      "https://example-sites.com/",
    ])
      expect((await browser.once(url)).status).toBe(404);
    for (const url of [
      "http://10.0.0.7/healthz",
      `${test.origin("nope")}/healthz`,
      `${APP}/healthz`,
    ])
      expect((await browser.once(url)).status).toBe(200);
    // The console and MCP must not be reachable from an origin that agents write pages for.
    expect((await browser.once(`${test.origin("trip")}/mcp`)).status).toBe(404);
  });

  it("limits bodies while reading them, and archives only for people signed in", async () => {
    const form = await browser.once(`${APP}/settings`, post(stream(3)));
    expect(form.status).toBe(413);
    expect((await browser.once(`${APP}/import`, post(stream(3)))).status).toBe(413);
    browser.signInToConsole(test.cookieOf("ann"));
    expect(await (await browser.once(`${APP}/import`, post(stream(3)))).text()).toBe(
      String(3 * 1024 * 1024),
    );
    const declared = await browser.once(`${APP}/mcp`, post("x", { "content-length": "99999999" }));
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ error: { code: "limit" } });
  });

  it("receives and sends archives", async () => {
    const upload = await browser.once(`${APP}/transfer/up_1`, { ...post("abc"), method: "PUT" });
    expect(await upload.json()).toEqual({ version: 3, files: 1 });
    // 404 and not 413: a guessed link is refused before the body is read.
    const guessed = await browser.once(
      `${APP}/transfer/up_guess`,
      post(stream(LIMITS.archiveBytes / 1024 ** 2 + 1)),
    );
    expect(guessed.status).toBe(404);
    expect(
      (
        await browser.once(
          `${APP}/transfer/up_1`,
          post(stream(LIMITS.archiveBytes / 1024 ** 2 + 1)),
        )
      ).status,
    ).toBe(413);
    test.services.transfer.sendDownload = async () => {
      throw refuse("not_found", "This link has expired. Ask for a new one.");
    };
    const download = await browser.once(`${APP}/transfer/down_1`);
    expect(download.status).toBe(404);
    expect((await jsonOf<{ error: unknown }>(download)).error).toEqual({
      code: "not_found",
      message: "This link has expired. Ask for a new one.",
    });
    expect((await browser.once(`${APP}/transfer/down_1`, { method: "DELETE" })).status).toBe(405);
  });

  it("imports a site for a key holder only", async () => {
    const url = `${APP}/transfer/import?name=Copy`;
    const refused = await browser.once(url, post("abc"));
    expect([refused.status, refused.headers.get("www-authenticate")]).toEqual([
      401,
      expect.stringContaining("Bearer"),
    ]);
    const token = test.people.allow(test.personOf("ann").id, { scopes: ["write"] });
    const made = await browser.once(url, post("abc", { authorization: `Bearer ${token}` }));
    expect([made.status, await made.json()]).toEqual([
      201,
      expect.objectContaining({ id: "site_new", name: "Copy" }),
    ]);
  });

  it("answers the share dialog, for owners and nobody it is not shared with", async () => {
    const site = test.addSite("trip", { visibility: "private" });
    test.addMember(site, "ann", "owner");
    test.addMember(site, "bob", "viewer");
    test.services.sites.get = async (actor) => {
      const role = roleIn(site, actor);
      if (!role) throw refuse("not_found", "There is no such site.");
      return { ...site, role, visibility: "private", url: "", draftUrl: "", lastChange: null };
    };
    test.services.sites.share = async (_, __, share) => void site.shares.push(share);
    const url = `${APP}/sites/${site.id}/sharing`;
    const add = (origin: string) =>
      post(JSON.stringify({ principal: `organization:${test.acme}`, role: "editor" }), {
        ...{ origin, "content-type": "application/json" },
      });
    expect((await browser.once(url)).status).toBe(401);
    for (const [name, seen, change] of [
      ["eve", 404, 404],
      ["bob", 200, 403],
      ["ann", 200, 200],
    ] as const) {
      browser.signInToConsole(test.cookieOf(name));
      expect([name, (await browser.once(url)).status]).toEqual([name, seen]);
      expect([name, (await browser.once(url, add(APP))).status]).toEqual([name, change]);
    }
    expect(site.shares.at(-1)?.principal).toBe(`organization:${test.acme}`);
    // A page that an agent wrote is on the same registrable domain, and still another origin.
    browser.signInToConsole(test.cookieOf("ann"));
    expect((await browser.once(url, add(test.origin("trip")))).status).toBe(403);
    expect((await browser.once(url, { method: "PUT" })).status).toBe(405);
  });

  it("hides unexpected errors behind a reference, and logs no token", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const token = `down_${"k3v9".repeat(10)}`;
    test.services.transfer.sendDownload = async () => {
      throw Object.assign(new Error("connection reset"), { detail: "row: private words" });
    };
    const response = await browser.once(`${APP}/transfer/${token}?key=hunter2`);
    const { error } = await jsonOf<{ error: { message: string; reference: string } }>(response);
    expect(response.status).toBe(500);
    expect(error.message).not.toContain("connection reset");
    const logged = log.mock.calls.flat().join(" ");
    log.mockRestore();
    expect(logged).toContain(error.reference);
    expect(logged).toContain("connection reset");
    expect(logged).not.toMatch(/k3v9|hunter2|private words/);
  });
});
