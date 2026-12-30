import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GENERATED, generate } from "../build.ts";
import { handleConsole } from "../src/console/index.tsx";
import { type Fixture, fixture } from "./console-fixture.ts";
import { testConfig } from "./support.ts";

const ORIGIN = testConfig.appOrigin;
const UNKNOWN = "This page did not understand that form.";

const get = ({ context }: Fixture, path: string) =>
  handleConsole(context, new Request(ORIGIN + path));

const html = async (server: Fixture, path: string) => (await get(server, path)).text();

function post(
  { context }: Fixture,
  path: string,
  fields: Record<string, string | string[]>,
  origin: string | null = ORIGIN,
) {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields))
    for (const each of [value].flat()) body.append(name, each);
  return handleConsole(
    context,
    new Request(ORIGIN + path, {
      method: "POST",
      body,
      ...(origin !== null && { headers: { origin } }),
    }),
  );
}

describe("getting in", () => {
  it("sends people who are not signed in to sign in, and back to where they were going", async () => {
    const response = await get(fixture("signed-out"), "/sites/site_trip/data/stops?cursor=a%26b");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/access/signin?return=%2Fsites%2Fsite_trip%2Fdata%2Fstops%3Fcursor%3Da%2526b",
    );
  });

  it.each([["https://evil.example"], ["null"], [null]])(
    "refuses a form sent from %s and changes nothing",
    async (origin) => {
      const server = fixture();
      const response = await post(server, "/sites/site_trip", { do: "trash" }, origin);
      expect(response.status).toBe(403);
      expect(server.calls).toEqual([]);
    },
  );

  it("changes nothing for a signed-out form", async () => {
    const server = fixture("signed-out");
    const response = await post(server, "/sites/site_trip", { do: "trash" });
    expect(response.headers.get("location")).toMatch(/^\/access\/signin\?/);
    expect(server.calls).toEqual([]);
  });

  it("does not send somebody who has just signed out straight back to signing in", async () => {
    const response = await get(fixture("signed-out"), "/");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('href="/access/signin?return=/"');
    expect(await html(fixture(), "/")).toContain('action="/access/signout"');
  });
});

describe("every page", () => {
  it("is locked down, and only its own script and style can run", async () => {
    const first = await get(fixture(), "/");
    const policy = first.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'self'");
    expect(policy).not.toContain("unsafe");
    expect(first.headers.get("cache-control")).toBe("no-store");
    const page = await first.text();
    expect(page.match(/<script[^>]*>/g)).toEqual([`<script nonce="${nonce}">`]);
    const shared = await html(fixture(), "/sites/site_trip");
    expect(shared).toMatch(/<script type="module" nonce="[^"]+" src="\/share.js">/);
    expect(await html(fixture(), "/share.js")).toContain("agent-share");
    expect(page.match(/<style[^>]*>/g)).toEqual([`<style nonce="${nonce}">`]);
    // The policy would block these, so using one means something on the page is silently dead.
    for (const path of ["/", "/connect", "/sites/site_trip", "/sites/site_trip/data/stops"])
      expect(await html(fixture(), path)).not.toMatch(/ (style|on[a-z]+)="/);

    const second = await get(fixture(), "/");
    expect(second.headers.get("content-security-policy")).not.toBe(policy);
  });

  it("understands every button it shows", async () => {
    let buttons = 0;
    const choices = { version: "1", draft: "9", live: "7" };
    for (const path of ["/trash", "/sites/site_trip"]) {
      const page = await html(fixture("me"), path);
      const actions = new Set([...page.matchAll(/name="do" value="([^"]+)"/g)].map(([, it]) => it));
      buttons += actions.size;
      for (const action of actions) {
        const answer = await (
          await post(fixture(), path, { ...choices, do: action as string })
        ).text();
        expect(answer, `${path}: ${action}`).not.toContain(UNKNOWN);
      }
    }
    expect(buttons).toBeGreaterThan(9);
    const nonsense = await post(fixture(), "/sites/site_trip", { do: "nonsense" });
    expect(await nonsense.text()).toContain(UNKNOWN);
  });

  it("shows an expected failure on a page with its status, message and a way back", async () => {
    const missing = await get(fixture(), "/sites/site_nope");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("There is no site &quot;site_nope&quot;");

    const taken = await post(fixture(), "/sites/site_trip", {
      do: "rename",
      name: "Trip",
      slug: "taken",
    });
    expect(taken.status).toBe(409);
    const page = await taken.text();
    expect(page).toContain("is taken. Choose another one.");
    expect(page).toContain('href="/sites/site_trip"');
  });

  it("never shows words taken from the address", async () => {
    const page = await html(fixture(), "/?done=%3Cb%3EPay+here&constructor=1");
    expect(page).not.toContain("Pay here");
    expect(await html(fixture(), "/?done=constructor")).not.toContain('role="status"');
    expect(await html(fixture(), "/?done=published")).toContain("Published. Visitors see");
  });

  it("treats names, messages, reasons and documents as text", async () => {
    const attack = `"><img src=x onerror=alert(1)><script>alert(1)</script>`;
    const server = fixture();
    const { sites, data } = server.context.services;
    const trip = await sites.get({} as never, "site_trip");
    const by = { origin: "visitor", id: "visitor:x", label: attack } as const;
    const document = {
      id: attack,
      rev: 1,
      data: { [attack]: attack, nested: { deep: attack } },
      createdAt: trip.createdAt,
      updatedAt: trip.updatedAt,
      by,
      mine: false,
      outside: true,
    };
    const at = trip.updatedAt;
    const renamed = { at, by, action: "site.renamed", detail: { name: attack, slug: attack } };
    const report = { at, by, action: "reported", detail: { reason: attack, path: attack } };
    const version = (await sites.history({} as never, "site_trip"))[0];
    if (!version) throw new Error("the fixture has versions");
    Object.assign(sites, {
      list: async () => [{ ...trip, name: attack, lastChange: { by, at: trip.updatedAt } }],
      get: async () => ({ ...trip, name: attack }),
      history: async () => [{ ...version, message: attack, by }],
      activity: async () => [renamed],
      reports: async () => [{ ...report, site: { id: "x", name: attack, slug: "x" } }],
    });
    data.query = async () => ({ documents: [document], nextCursor: attack, total: 1 });
    for (const path of ["/", "/reports", "/sites/site_trip", "/sites/site_trip/data/stops"]) {
      const page = await html(server, path);
      expect(page, path).toContain("&lt;script&gt;alert(1)");
      expect(page, path).not.toContain("<img");
      expect(page, path).not.toContain("<script>alert");
    }
  });
});

describe("sites", () => {
  it("separates your sites from those shared with you, and says who changed them last", async () => {
    const page = await html(fixture(), "/");
    const [yours, shared] = page.split("Shared with you") as [string, string];
    expect(yours).toContain("China trip 2027");
    expect(yours).toMatch(/Changed by Codex, <time[^>]*>2 hours ago/);
    expect(yours).toContain("Draft only");
    expect(shared).toContain("Book club");
    expect(shared).toContain("Ann via Claude");
  });

  it("starts a new person off with the server's real address in every agent's instructions", async () => {
    const page = await html(fixture("empty", "https://sites.example.com"), "/");
    expect(page).toContain(
      "claude mcp add --transport http agent-sites https://sites.example.com/mcp",
    );
    expect(page).toContain("codex mcp add agent-sites --url https://sites.example.com/mcp");
    expect(page).toContain("codex mcp login agent-sites");
    expect(page).toContain("&quot;serverUrl&quot;: &quot;https://sites.example.com/mcp&quot;");
    expect(page).not.toContain("cannot reach this server yet");
  });

  it.each([
    "http://localhost:8787",
    "https://localhost",
    "https://192.168.1.4",
    "http://a.example",
  ])("says that cloud agents cannot reach %s", async (origin) => {
    const { context } = fixture("full", origin);
    const page = await (await handleConsole(context, new Request(`${origin}/connect`))).text();
    for (const agent of ["Claude", "ChatGPT", "Manus"])
      expect(page).toContain(`${agent} cannot reach this server yet`);
    expect(page).not.toContain("Codex cannot reach");
  });
});

describe("one site", () => {
  it("puts what needs a person first: hosts, secrets, failed sources and the draft", async () => {
    const page = await html(fixture(), "/sites/site_trip");
    const block = page.slice(page.indexOf("Needs attention"), page.indexOf("On this page"));
    expect(block).toContain("fonts.example.net");
    expect(block).not.toContain("tile.openstreetmap.org");
    expect(block).toContain("RAIL_TOKEN");
    expect(block).not.toContain("WEATHER_KEY");
    expect(block).toContain("api.weather.example answered 503");
    expect(block).toContain("Publish version 9");
    // Publishing opens a collection to strangers, so it says so beside the button.
    expect(block).toContain("comments: anyone who can open the site can read and add");
    expect(block).not.toContain("stops (");
  });

  it("offers each role only what it can do", async () => {
    const owner = await html(fixture(), "/sites/site_trip");
    const editor = await html(fixture(), "/sites/site_books");
    const viewer = await html(fixture(), "/sites/site_viewer");
    for (const action of ["allow-host", "secret", "trash"]) {
      expect(owner).toContain(`value="${action}"`);
      expect(editor).not.toContain(`value="${action}"`);
      expect(viewer).not.toContain(`value="${action}"`);
    }
    for (const page of [owner, editor, viewer])
      expect(page).toMatch(/<agent-share src="\/sites\/site_\w+\/sharing">/);
    expect(editor).toContain('value="publish"');
    expect(editor).toContain('name="data"');
    expect(viewer).not.toContain('value="publish"');
    expect(viewer).not.toContain('name="data"');
    expect(viewer).not.toContain("--draft");
    expect(viewer).toContain('href="https://quarterly-numbers.sites.example.org"');
  });

  it.each([
    [
      {
        do: "approve-agent",
        version: "5",
        live: "4",
        address: "https://quarterly-numbers.sites.example.org",
      },
      "approved",
      ["approvePublication", "site_trip", 5, 4, "https://quarterly-numbers.sites.example.org"],
    ],
    [
      { do: "publish", version: "5", draft: "9", live: "7" },
      "published",
      ["publish", "site_trip", 5, { draft: 9, live: 7 }],
    ],
    [
      { do: "publish", version: "9", draft: "9", live: "0" },
      "published",
      ["publish", "site_trip", 9, { draft: 9, live: null }],
    ],
    [{ do: "open" }, "opened", ["share", "site_trip", { principal: "everyone", role: "viewer" }]],
    [{ do: "close" }, "closed", ["unshare", "site_trip", "everyone"]],
    [
      { do: "allow-host", host: "fonts.example.net" },
      "allowed",
      ["setHostApproval", "site_trip", "fonts.example.net", true],
    ],
    [
      { do: "remove-host", host: "tile.openstreetmap.org" },
      "blocked",
      ["setHostApproval", "site_trip", "tile.openstreetmap.org", false],
    ],
    [{ do: "refresh", source: "trains" }, "refreshed", ["refresh", "site_trip", "trains"]],
    [{ do: "refresh", source: "weather" }, "refresh-failed", ["refresh", "site_trip", "weather"]],
    [
      { do: "delete-secret", name: "WEATHER_KEY" },
      "secret-deleted",
      ["deleteSecret", "site_trip", "WEATHER_KEY"],
    ],
    [{ do: "rename", name: "Trip" }, "renamed", ["rename", "site_trip", { name: "Trip" }]],
  ])("does %j and comes back with a message", async (fields, message, call) => {
    const server = fixture();
    const response = await post(server, "/sites/site_trip", fields as Record<string, string>);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/sites/site_trip?done=${message}`);
    expect(server.calls).toEqual([call]);
  });

  it("saves a secret without repeating its value anywhere", async () => {
    const server = fixture();
    const input = { name: "RAIL_TOKEN", host: "rail.example", value: "hunter2hunter2" };
    const response = await post(server, "/sites/site_trip", { do: "secret", ...input });
    expect(server.calls).toEqual([["setSecret", "site_trip", input]]);
    expect(response.headers.get("location")).toBe("/sites/site_trip?done=secret");
    expect(await response.text()).toBe("");
  });

  it.each([
    { do: "publish", version: "1.5", draft: "9", live: "7" },
    { do: "publish", version: "-1", draft: "9", live: "7" },
    { do: "publish", version: "5" },
    { do: "publish", version: "5", draft: "9" },
    { do: "secret", name: "A", host: "a.example", value: "  " },
    { do: "constructor" },
    {},
  ])("refuses the form %j", async (fields) => {
    const server = fixture();
    const response = await post(server, "/sites/site_trip", fields as Record<string, string>);
    expect(response.status).toBe(400);
    expect(server.calls).toEqual([]);
  });

  it("starts a download, with data only when asked", async () => {
    const server = fixture();
    const response = await post(server, "/sites/site_trip", { do: "download" });
    expect(response.headers.get("location")).toBe(`${ORIGIN}/transfer/token123`);
    await post(server, "/sites/site_trip", { do: "download", data: "yes" });
    expect(server.calls.map(([, , input]) => input)).toEqual([
      { includeData: false },
      { includeData: true },
    ]);
  });

  it("shows entries with who wrote them, and passes the cursor on whole", async () => {
    const page = await html(fixture(), "/sites/site_trip/data/stops");
    expect(page).toContain("Summer Palace");
    expect(page).toContain("Ann via Claude");
    expect(page).toContain("Agent, partly from outside");
    expect(page).toContain("cursor=next%2F50%3F");
    expect((await get(fixture(), "/sites/site_viewer/data/stops")).status).toBe(404);
    expect((await get(fixture(), "/sites/site_trip/data/constructor")).status).toBe(404);
  });
});

describe("with an owner key", () => {
  it("hides sharing, and still lets the owner open a site to everyone", async () => {
    const page = await html(fixture("me"), "/sites/site_trip");
    expect(page).not.toContain("agent-share src");
    expect(page).toContain('value="close"');
    expect(await html(fixture("me"), "/sites/site_rota")).toContain('value="open"');
  });

  it("gives the key for agents, and only to agents that can use one", async () => {
    const page = await html(fixture("me"), "/connect");
    expect(page).toContain("--header &quot;Authorization: Bearer me_9f3kq0m1x7&quot;");
    expect(page).toContain("export AGENT_SITES_KEY=me_9f3kq0m1x7");
    expect(page).not.toContain("ChatGPT");
    const others = await html(fixture(), "/connect");
    expect(others).not.toContain("Bearer");
    expect(others).toContain('href="https://access.example.com/agents"');
  });
});

describe("other pages", () => {
  it("keeps reports for admins", async () => {
    expect(await html(fixture(), "/reports")).toContain("asks for my bank password");
    const member = fixture("member");
    expect((await get(member, "/reports")).status).toBe(403);
    expect(await html(member, "/")).not.toContain('href="/reports"');
  });

  it("imports an uploaded archive", async () => {
    const server = fixture();
    const body = new FormData();
    body.set("archive", new File([new Uint8Array(5)], "site.tar.gz"));
    body.set("name", "Copy");
    const response = await handleConsole(
      server.context,
      new Request(`${ORIGIN}/import`, { method: "POST", body, headers: { origin: ORIGIN } }),
    );
    expect(response.headers.get("location")).toBe("/sites/site_trip?done=imported");
    expect(server.calls).toEqual([["importSite", 5, { name: "Copy" }]]);
    expect((await post(server, "/import", {})).status).toBe(400);
  });

  it("restores from trash", async () => {
    const server = fixture();
    expect(await html(server, "/trash")).toContain("Garden plan");
    const response = await post(server, "/trash", { do: "restore", site: "site_old" });
    expect(server.calls).toEqual([["restore", "site_old"]]);
    expect(response.headers.get("location")).toBe("/sites/site_trip?done=restored");
  });
});

it("the share dialog is built from the current source", () => {
  expect(readFileSync(GENERATED, "utf8")).toBe(generate());
});
