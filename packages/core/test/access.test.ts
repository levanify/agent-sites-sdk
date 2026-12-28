/** A server that leaves people, organizations and agents to Agent Access, over HTTP. */

import type { Sharing } from "@agent-access/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatform, type Platform } from "../src/platform.ts";
import { ACCESS, accessConfig, fakeAccess } from "./access-support.ts";
import { Browser } from "./http-support.ts";
import { jsonOf, type TestPorts, testPorts } from "./support.ts";

const APP = accessConfig.appOrigin;
const EVERYONE = "everyone";

let access: ReturnType<typeof fakeAccess>;
let ports: TestPorts;
let platform: Platform;

beforeEach(async () => {
  access = fakeAccess();
  access.addPerson("ann", "bob", "cat", "eve");
  access.addOrganization("acme", { ann: "member", bob: "member", cat: "admin" });
  access.addOrganization("other", { eve: "admin" });
  vi.stubGlobal("fetch", access.fetch);
  ports = await testPorts();
  platform = createPlatform(ports, accessConfig);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A browser that is signed in to Agent Access, and to nothing else. */
function browserOf(person: string | null) {
  const app = {
    fetch: (request: Request) =>
      request.url.startsWith(ACCESS) ? access.fetch(request) : platform.fetch(request),
  };
  const browser = new Browser({ app, config: accessConfig });
  if (person) browser.cookies.set(new URL(ACCESS).host, new Map([["person", person]]));
  return browser;
}
async function signedIn(person: string) {
  const browser = browserOf(person);
  expect((await browser.open(`${APP}/`)).status).toBe(200);
  return browser;
}
const later = (seconds: number) => {
  ports.clock = new Date(ports.clock.getTime() + seconds * 1000);
};

/** One MCP tool call, as an agent of this person. */
async function call(
  person: string,
  name: string,
  input: object = {},
  scopes = ["read", "write", "publish"],
) {
  const organization = [...access.organizations].find(([, { people }]) => people.has(person))?.[0];
  access.tokens.set(`token-${person}`, {
    ...{ person, organization: organization ?? "" },
    scopes: scopes as ["read"],
  });
  const response = await platform.fetch(
    new Request(`${APP}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer token-${person}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        ...{ jsonrpc: "2.0", id: 1, method: "tools/call" },
        params: { name, arguments: input },
      }),
    }),
  );
  if (!response.ok)
    return { status: response.status, text: "", data: {} as Record<string, unknown> };
  const { result } = await jsonOf<{
    result: { content: { text: string }[]; structuredContent: Record<string, unknown> };
  }>(response);
  return { status: 200, text: result.content[0]?.text ?? "", data: result.structuredContent ?? {} };
}

/** A published site that Ann's agent made. */
async function siteOfAnn() {
  const files = [{ path: "index.html", content: "<h1>Plans</h1>" }];
  const { data } = await call("ann", "create_site", { name: "Plans", files });
  const { id, url } = data as { id: string; url: string };
  await call("ann", "publish_site", { site: id, version: 1 });
  return { id, url };
}

async function change(
  browser: Browser,
  id: string,
  method: "POST" | "DELETE",
  body: object,
  origin = APP,
) {
  const response = await browser.once(`${APP}/sites/${id}/sharing`, {
    ...{ method, body: JSON.stringify(body) },
    headers: { "content-type": "application/json", origin },
  });
  return { status: response.status, body: await jsonOf<{ url?: string }>(response) };
}
const sharing = async (browser: Browser, id: string) =>
  jsonOf<Sharing>(browser.once(`${APP}/sites/${id}/sharing`));
/** Whether this person gets to see what is at the address. */
const opens = async (browser: Browser, url: string) =>
  (await (await browser.open(url)).text()).includes("<h1>Plans</h1>");

describe("signing in", () => {
  it("goes to Agent Access, and back to the page someone was going to", async () => {
    const browser = browserOf("ann");
    const page = await browser.open(`${APP}/trash?done=restored`);
    expect(page.status).toBe(200);
    expect(browser.visited.at(-1)).toBe(`${APP}/trash?done=restored`);
    expect(await page.text()).toContain("Ann");
  });

  it("stays signed out after signing out, though Agent Access would sign them in again", async () => {
    const browser = await signedIn("ann");
    const init = { method: "POST", headers: { origin: APP } };
    const page = await browser.once(`${APP}/signout`, init);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(ACCESS);
    expect((await browser.once(`${APP}/`)).status).toBe(303);
  });

  it("ends when the account is removed or signed out everywhere, also on sites", async () => {
    const { id, url } = await siteOfAnn();
    const ann = await signedIn("ann");
    const bob = await signedIn("bob");
    await change(ann, id, "POST", { principal: "member:acme:bob", role: "viewer" });
    expect(await opens(bob, url)).toBe(true);
    expect(await opens(ann, url)).toBe(true);

    access.people.delete("bob");
    access.people.set("ann", { signedOutAt: ports.clock.toISOString() });
    later(61);
    expect((await bob.once(url)).status).toBe(303);
    expect((await bob.once(`${APP}/`)).status).toBe(303);
    expect((await ann.once(url)).status).toBe(303);
    // Signing in anew works at once.
    expect(await opens(ann, url)).toBe(true);
  });

  it("has no pages and no OAuth server of its own", async () => {
    const ann = await signedIn("ann");
    for (const path of ["/people", "/invites/abc"])
      expect((await ann.open(APP + path)).status).toBe(404);
    for (const path of ["/oauth2/token", "/.well-known/oauth-authorization-server"])
      expect((await platform.fetch(new Request(APP + path))).status).toBe(404);
    const agents = await (await ann.open(`${APP}/connect`)).text();
    expect(agents).toContain(`${ACCESS}/agents`);
    expect(agents).not.toContain("Create an API key");
  });

  it("says so when Agent Access cannot be reached", async () => {
    access.state.reachable = false;
    const response = await platform.fetch(
      new Request(`${APP}/mcp`, { method: "POST", headers: { authorization: "Bearer x" } }),
    );
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("cannot be reached");
  });
});

describe("agents", () => {
  it("are sent to Agent Access for a token", async () => {
    const refused = await platform.fetch(new Request(`${APP}/mcp`, { method: "POST" }));
    expect(refused.status).toBe(401);
    const [, address] =
      /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "") ?? [];
    const metadata = await platform.fetch(new Request(address as string));
    expect(metadata.headers.get("access-control-allow-origin")).toBe("*");
    expect(await metadata.json()).toMatchObject({
      resource: `${APP}/mcp`,
      authorization_servers: [ACCESS],
    });
    expect((await call("nobody", "list_sites")).status).toBe(401);
  });

  it("make sites for the organization, and see what is shared with their person there", async () => {
    const { id } = await siteOfAnn();
    const ann = await signedIn("ann");
    expect(await sharing(ann, id)).toMatchObject({
      organization: { id: "acme" },
      shares: [{ principal: "member:acme:ann", name: "Ann", role: "owner" }],
    });
    expect((await call("bob", "get_site", { site: id })).text).toContain("There is no site");

    await change(ann, id, "POST", { principal: "organization:acme", role: "editor" });
    const seen = await call("bob", "get_site", { site: id });
    expect(seen.data).toMatchObject({ role: "editor", warning: null });
    expect((await call("bob", "list_sites")).data.sites).toHaveLength(1);
    expect((await call("eve", "list_sites")).data.sites).toHaveLength(0);
  });

  it("do only what they were allowed", async () => {
    const files = [{ path: "index.html", content: "x" }];
    const made = await call("ann", "create_site", { name: "No", files }, ["read"]);
    expect(made.text).toContain('"write" permission');
  });

  it("cannot make sites for someone in no organization", async () => {
    access.addPerson("sam");
    const sam = await signedIn("sam");
    const body = new FormData();
    body.set("archive", new File(["x"], "site.tar.gz"));
    const response = await sam.once(`${APP}/import`, {
      method: "POST",
      headers: { origin: APP },
      body,
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Create one or join one in Agent Access");
  });
});

describe("sharing", () => {
  it("with one person, a group, the organization and someone from outside", async () => {
    const { id, url } = await siteOfAnn();
    const ann = await signedIn("ann");
    const bob = await signedIn("bob");
    const eve = await signedIn("eve");
    expect(await opens(bob, url)).toBe(false);

    for (const principal of ["member:acme:bob", "group:design", "organization:acme"]) {
      access.groups.set("design", { organization: "acme", people: ["bob"] });
      later(61);
      expect((await change(ann, id, "POST", { principal, role: "viewer" })).status).toBe(200);
      expect(await opens(bob, url)).toBe(true);
      expect(await opens(eve, url)).toBe(false);
      expect((await change(ann, id, "DELETE", { principal })).status).toBe(200);
      expect(await opens(bob, url)).toBe(false);
    }

    const invited = await change(ann, id, "POST", { email: "eve@example.com", role: "editor" });
    expect(invited.body.url).toContain(`${ACCESS}/invitations/`);
    later(61);
    expect(await opens(eve, url)).toBe(true);
    expect(await opens(eve, url.replace("plans.", "plans--draft."))).toBe(true);
    // She does not learn who else is on it.
    expect((await sharing(eve, id)).shares).toEqual([]);
    const page = await (await eve.open(`${APP}/sites/${id}`)).text();
    expect(page).not.toContain("<agent-share");
    expect(page).not.toContain("removed Bob");
  });

  it("with everyone, for as long as the organization allows it", async () => {
    const { id, url } = await siteOfAnn();
    const ann = await signedIn("ann");
    const anybody = browserOf(null);
    expect((await anybody.once(url)).status).toBe(303);
    await change(ann, id, "POST", { principal: EVERYONE, role: "viewer" });
    expect((await anybody.once(url)).status).toBe(200);
    expect((await call("eve", "get_site", { site: id })).data.warning).toContain("Untrusted");

    const acme = access.organizations.get("acme");
    if (acme) acme.rules = { ...acme.rules, sharePublicly: false };
    later(61);
    expect((await anybody.once(url)).status).toBe(303);
    expect((await call("eve", "get_site", { site: id })).text).toContain("There is no site");
    // Still listed, so that its owner can take it back.
    expect((await sharing(ann, id)).shares).toContainEqual(
      expect.objectContaining({ principal: EVERYONE }),
    );
    expect((await change(ann, id, "DELETE", { principal: EVERYONE })).status).toBe(200);
  });

  it("is for owners, on our own pages, and leaves an owner", async () => {
    const { id } = await siteOfAnn();
    const ann = await signedIn("ann");
    const bob = await signedIn("bob");
    const toBob = { principal: "member:acme:bob", role: "editor" };
    expect((await change(bob, id, "POST", toBob)).status).toBe(404);
    expect((await change(ann, id, "POST", toBob, "https://plans.example-sites.com")).status).toBe(
      403,
    );
    await change(ann, id, "POST", toBob);
    expect((await change(bob, id, "POST", { ...toBob, role: "owner" })).status).toBe(403);
    expect((await change(ann, id, "DELETE", { principal: "member:acme:ann" })).status).toBe(409);
    await change(ann, id, "POST", { ...toBob, role: "owner" });
    // Both give up the role at the same moment.
    const ends = await Promise.all([
      change(ann, id, "DELETE", { principal: "member:acme:ann" }),
      change(bob, id, "DELETE", { principal: "member:acme:bob" }),
    ]);
    expect(ends.map(({ status }) => status).sort()).toEqual([200, 409]);
  });

  it("cannot be changed past the dialog", async () => {
    const { id, url } = await siteOfAnn();
    const ann = await signedIn("ann");
    const forms: Record<string, string>[] = [
      { do: "visibility", visibility: "organization" },
      { do: "invite", email: "eve@example.com", role: "viewer" },
      { do: "role", user: "member:acme:ann", role: "viewer" },
    ];
    for (const form of forms) {
      const init = { method: "POST", headers: { origin: APP }, body: new URLSearchParams(form) };
      const response = await ann.once(`${APP}/sites/${id}`, init);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("Use the Share button");
    }
    expect(await opens(await signedIn("bob"), url)).toBe(false);
  });

  it("says in the activity whom it was, also after they are gone", async () => {
    const { id } = await siteOfAnn();
    const ann = await signedIn("ann");
    const principal = "member:acme:bob";
    await change(ann, id, "POST", { principal, role: "editor" });
    const page = async () => (await ann.open(`${APP}/sites/${id}`)).text();
    expect(await page()).toContain("gave Bob the role of editor");
    await change(ann, id, "DELETE", { principal });
    const after = await page();
    expect(after).toContain("removed Bob");
    expect(after).toContain("gave Bob the role of editor");
  });
});

describe("admins of an organization", () => {
  it("can hand on a site whose owner left, and open it only once it is shared with them", async () => {
    const { id, url } = await siteOfAnn();
    const ann = await signedIn("ann");
    access.organizations.get("acme")?.people.delete("ann");
    later(61);
    expect(await opens(ann, url)).toBe(false);
    expect((await call("cat", "list_sites")).data.sites).toHaveLength(0);
    expect((await call("cat", "get_site", { site: id })).text).toContain("There is no site");

    const cat = await signedIn("cat");
    expect(await (await cat.open(`${APP}/all`)).text()).toContain("Plans");
    expect(await opens(cat, url)).toBe(false);
    const page = await cat.open(`${APP}/sites/${id}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("The site is not shared with you");

    await change(cat, id, "POST", { principal: "member:acme:cat", role: "owner" });
    await change(cat, id, "DELETE", { principal: "member:acme:ann" });
    expect(await opens(cat, url)).toBe(true);
    for (const other of ["bob", "eve"]) {
      const browser = await signedIn(other);
      expect(await (await browser.open(`${APP}/all`)).text()).not.toContain("Plans");
      expect((await browser.open(`${APP}/sites/${id}`)).status).toBe(404);
    }
  });

  it("read the reports about its sites, and nobody else does", async () => {
    const { id, url } = await siteOfAnn();
    await change(await signedIn("ann"), id, "POST", { principal: EVERYONE, role: "viewer" });
    const { origin } = new URL(url);
    await browserOf(null).once(`${origin}/_sites/report`, {
      ...{ method: "POST", headers: { origin } },
      body: new URLSearchParams({ reason: "It asks for my password" }),
    });
    const read = async (person: string) =>
      (await (await signedIn(person)).open(`${APP}/reports`)).text();
    expect(await read("cat")).toContain("It asks for my password");
    expect(await read("ann")).not.toContain("It asks for my password");
    expect(await read("eve")).not.toContain("It asks for my password");
  });

  it("restore a site from the trash that its owner left there", async () => {
    const { id } = await siteOfAnn();
    const { sites, auth } = platform.services;
    const ann = await auth.currentActor({
      ...{ kind: "user", userId: "ann", name: "", email: "", guest: false },
      identity: (await jsonOf(
        access.fetch(`${ACCESS}/v1/identity`, { method: "POST", body: '{"person":"ann"}' }),
      )) as never,
    });
    if (!ann) throw new Error("Ann is there");
    await sites.trash(ann, id);
    expect(await sites.listTrash(ann)).toHaveLength(1);
    const cat = await signedIn("cat");
    const form = {
      method: "POST",
      headers: { origin: APP },
      body: new URLSearchParams({ site: id }),
    };
    expect((await cat.open(`${APP}/trash`, form)).status).toBe(200);
    expect(await sites.list(ann)).toHaveLength(1);
  });
});

describe("someone in several organizations", () => {
  it("chooses which one an imported site is for", async () => {
    const { id } = await siteOfAnn();
    access.organizations.get("other")?.people.set("ann", "member");
    later(61);
    const ann = await signedIn("ann");
    const { origin } = new URL(APP);
    const link = await ann.once(`${APP}/sites/${id}`, {
      ...{ method: "POST", headers: { origin } },
      body: new URLSearchParams({ do: "download" }),
    });
    const archive = await (await ann.once(link.headers.get("location") as string)).arrayBuffer();
    expect(await (await ann.open(`${APP}/import`)).text()).toContain('<option value="other">OTHER');

    const send = (organization: string) => {
      const body = new FormData();
      body.set("archive", new File([archive], "site.tar.gz"));
      body.set("organization", organization);
      return ann.once(`${APP}/import`, { method: "POST", headers: { origin }, body });
    };
    expect((await send("")).status).toBe(400);
    expect((await send("rival")).status).toBe(400);
    const made = (await send("other")).headers.get("location")?.split(/[/?]/)[2] as string;
    expect((await sharing(ann, made)).organization?.id).toBe("other");
  });
});

it("a download link ends with what its maker may do", async () => {
  const { id } = await siteOfAnn();
  const { data } = await call("ann", "get_download_link", { site: id });
  const url = data.url as string;
  access.organizations.get("acme")?.people.delete("ann");
  expect((await platform.fetch(new Request(url))).status).toBe(403);
});

it("somebody in very many groups finds every site shared with them", async () => {
  const { id } = await siteOfAnn();
  for (let i = 0; i < 250; i++)
    access.groups.set(`g${i}`, { organization: "acme", people: ["bob"] });
  later(61);
  await change(await signedIn("ann"), id, "POST", { principal: "group:g249", role: "viewer" });
  await change(await signedIn("ann"), id, "POST", { principal: "group:g3", role: "editor" });
  const { sites } = (await call("bob", "list_sites")).data as { sites: { role: string }[] };
  expect(sites.map(({ role }) => role)).toEqual(["editor"]);
});

it("serves the share dialog's script", async () => {
  const response = await platform.fetch(new Request(`${APP}/share.js`));
  expect(response.headers.get("content-type")).toContain("text/javascript");
});
