/**
 * Two organizations on one server, each with a site that looks just like the other one: the same files,
 * collections, documents, sources and secrets. Nothing that belongs to one works on the other.
 */
import { expect, test } from "vitest";
import type { DataContext, Scope, UserActor } from "../src/contracts.ts";
import { sql } from "../src/db/sql.ts";
import { actor, agentOf, crowd } from "./crowd.ts";
import { Browser } from "./http-support.ts";
import { createPlatform, handleMcp, type Services } from "./promises.ts";
import { type TestPorts, testConfig, testPorts } from "./support.ts";

const APP = testConfig.appOrigin;
const SECRET = "a-value-that-only-acme-knows";
const at = (slug: string) => `http://${slug}.localhost:8787`;

async function world() {
  const requests: Request[] = [];
  const ports: TestPorts = await testPorts(async (request) => {
    requests.push(request);
    return Response.json({ degrees: 21 });
  });
  const { people, ann } = crowd();
  const globex = people.organization("Globex");
  const { id: zoeId } = people.person("zoe", globex);
  people.join(zoeId, globex, "admin");
  const zoe = await actor(people, zoeId);
  const owner = await actor(people, ann.id);
  const { services, fetch, tick } = createPlatform(ports, testConfig, people);
  const app = { app: { fetch }, config: testConfig };

  /** `mark` is in everything that must not be seen from the other side. */
  const add = async (user: UserActor, slug: string, mark: string) => {
    const { id } = await services.sites.create(user, { name: `${mark} trip`, slug });
    const manifest = {
      format: 1,
      name: `${mark} trip`,
      collections: { notes: { access: { read: "viewer", create: "anyone" } }, weather: {} },
      hosts: ["maps.example.org"],
      sources: {
        weather: {
          ...{ url: "https://api.example.org/", into: "weather" },
          headers: { authorization: "Bearer {{secret:API_KEY}}" },
        },
      },
    };
    const changes = [
      { path: "site.json", content: JSON.stringify(manifest) },
      { path: "index.html", content: `<h1>${mark}</h1>` },
    ];
    await services.sites.commit(user, id, { baseVersion: 0, changes, message: mark });
    await services.sites.publish(user, id, 1);
    const version = await services.sites.unchecked.version(id, 1);
    const as = (who: UserActor): DataContext => ({
      ...{ siteId: id, manifest: version.manifest, actor: who, membership: "owner" },
    });
    await services.data.write(as(user), [
      { op: "create", collection: "notes", id: "first", data: { text: mark } },
      { op: "create", collection: "notes", id: "second", data: { text: mark } },
    ]);
    return { id, slug, user, as };
  };
  const acme = await add(owner, "acme", "Acme");
  const other = await add(zoe, "globex", "Globex");
  const signedIn = (user: UserActor) => {
    const browser = new Browser(app);
    browser.signInToConsole(people.signIn(user.userId));
    return browser;
  };
  return { ports, people, services, fetch, tick, requests, acme, other, signedIn, app };
}

type World = Awaited<ReturnType<typeof world>>;
const documents = async ({ services }: World, { as, user }: World["acme"]) =>
  (await services.data.query(as(user), "notes", {})).documents.map(({ id, rev, data }) => ({
    ...{ id, rev, data },
  }));

test("the owner and admin of one organization can do nothing to a site of another", async () => {
  const { services, ports, acme, other } = await world();
  await services.sources.setSecret(acme.user, acme.id, {
    ...{ name: "API_KEY", host: "api.example.org", value: SECRET },
  });
  const before = await ports.control.batch([sql`SELECT * FROM sites`, sql`SELECT * FROM activity`]);
  const { sites, sources, transfer } = services;
  const changes = [{ path: "index.html", content: "mine" }];
  const tries: Record<string, (user: UserActor, key: string) => Promise<unknown>> = {
    get: (user, key) => sites.get(user, key),
    history: (user, key) => sites.history(user, key),
    activity: (user, key) => sites.activity(user, key),
    commit: (user, key) => sites.commit(user, key, { baseVersion: 1, changes, message: "" }),
    publish: (user, key) => sites.publish(user, key, 1),
    approve: (user, key) => sites.approvePublication(user, key, 1, 1, at("acme")),
    share: (user, key) => sites.share(user, key, { principal: "everyone", role: "viewer" }),
    unshare: (user, key) => sites.unshare(user, key, `member:${acme.id}:${acme.user.userId}`),
    host: (user, key) => sites.setHostApproval(user, key, "maps.example.org", true),
    rename: (user, key) => sites.rename(user, key, { name: "Mine", slug: "mine" }),
    trash: (user, key) => sites.trash(user, key),
    restore: (user, key) => sites.restore(user, key),
    status: (user, key) => sources.status(user, key),
    refresh: (user, key) => sources.refresh(user, key, "weather"),
    secrets: (user, key) => sources.listSecrets(user, key),
    secret: (user, key) =>
      sources.setSecret(user, key, {
        name: "API_KEY",
        host: "evil.example.org",
        value: "mine-now",
      }),
    forget: (user, key) => sources.deleteSecret(user, key, "API_KEY"),
    download: (user, key) => transfer.createDownload(user, key, { includeData: true }),
    upload: (user, key) =>
      transfer.createUpload(agentOf(user), key, { baseVersion: 1, mode: "merge", message: "" }),
  };
  for (const [name, attempt] of Object.entries(tries))
    for (const key of [acme.id, acme.slug])
      await expect(attempt(other.user, key), name).rejects.toMatchObject({ code: "not_found" });

  const all = JSON.stringify([
    await sites.list(other.user),
    await sites.listTrash(other.user),
    await sites.reports(other.user),
  ]);
  expect(all).toContain("Globex");
  expect(all).not.toMatch(/Acme|acme/);
  expect(
    await ports.control.batch([sql`SELECT * FROM sites`, sql`SELECT * FROM activity`]),
  ).toEqual(before);
});

test("sites that name everything alike share no document, cursor, source or secret", async () => {
  const here = await world();
  const { services, requests, acme, other, tick } = here;
  const { data, sources } = services;
  const untouched = await documents(here, acme);

  await data.write(other.as(other.user), [
    { op: "update", collection: "notes", id: "first", data: { text: "changed" } },
    { op: "delete", collection: "notes", id: "second" },
    { op: "create", collection: "notes", id: "third", data: {} },
  ]);
  expect(await documents(here, acme)).toEqual(untouched);
  expect((await data.stats(acme.as(acme.user)))[0]).toMatchObject({ documents: 2 });

  await sources.setSecret(acme.user, acme.id, {
    ...{ name: "API_KEY", host: "api.example.org", value: SECRET },
  });
  expect((await sources.refresh(other.user, other.id, "weather")).state).toBe("waiting");
  await tick();
  expect(requests).toEqual([]);
  expect((await sources.refresh(acme.user, acme.id, "weather")).state).toBe("ok");
  expect(requests).toHaveLength(1);
  expect((await sources.status(other.user, other.id))[0]?.state).toBe("waiting");
  expect((await data.query(other.as(other.user), "weather", {})).total).toBe(0);
  expect(await sources.listSecrets(other.user, other.id)).toEqual([]);
});

test("a review or an approved host of one site counts nowhere else", async () => {
  const { services, acme, other } = await world();
  const { sites } = services;
  // The same person owns both, so that only the site tells them apart.
  const second = await sites.create(acme.user, { name: "Second" });
  const changes = [{ path: "site.json", content: '{"format":1,"name":"Second"}' }];
  await sites.commit(acme.user, second.id, { baseVersion: 0, changes, message: "" });
  await sites.setHostApproval(acme.user, acme.id, "maps.example.org", true);
  expect(await sites.unchecked.approvedHosts(second.id)).toEqual([]);
  expect(await sites.unchecked.approvedHosts(other.id)).toEqual([]);

  await sites.approvePublication(
    acme.user,
    acme.id,
    1,
    1,
    (await sites.get(acme.user, acme.id)).url,
  );
  const agent = agentOf(acme.user, { delegated: true });
  await expect(sites.publish(agent, second.id, 1, { draft: 1, live: null })).rejects.toMatchObject({
    code: "conflict",
  });
});

test("a session, a sign-in code and a cookie are good for one site only", async () => {
  const { services, signedIn, acme, other, fetch } = await world();
  const browser = signedIn(acme.user);
  expect((await browser.open(`${at("acme")}/`)).status).toBe(200);
  const cookies = browser.cookies.get("acme.localhost:8787");
  expect(cookies?.size).toBeGreaterThan(0);
  const cookie = [...(cookies ?? [])].map(([name, value]) => `${name}=${value}`).join("; ");
  const ask = (slug: string, path: string, init: RequestInit = {}) =>
    fetch(new Request(at(slug) + path, { ...init, headers: { cookie, ...init.headers } }));
  expect((await ask("acme", "/_sites/me")).status).toBe(200);
  expect((await ask("globex", "/_sites/me")).status).toBe(401);
  expect((await ask("globex", "/_sites/data/notes")).status).toBe(401);

  const { sessions } = services;
  const code = await sessions.createCode(acme.user, acme.id);
  expect(await sessions.redeem(other.id, code)).toBeNull();
  const again = await sessions.createCode(acme.user, acme.id);
  const token = await sessions.redeem(acme.id, again);
  expect(token).toBeTypeOf("string");
  expect(await sessions.redeem(acme.id, again)).toBeNull();
  expect(await sessions.user(other.id, `${token}`)).toBeNull();
  // Ending it elsewhere does not end it here.
  await sessions.end(other.id, `${token}`);
  expect(await sessions.user(acme.id, `${token}`)).toMatchObject({ userId: acme.user.userId });
});

test("an agent is held to its organization and scopes, whatever id it is given", async () => {
  const { people, ports, services, acme, other } = await world();
  const context = { ports, config: testConfig, people, services: services as Services };
  const ask = async (user: UserActor, scopes: Scope[], name: string, args: object) => {
    const token = people.allow(user.userId, { name: "Codex", scopes });
    const response = await handleMcp(
      context,
      new Request(`${APP}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        }),
      }),
    );
    return response.text();
  };
  const all: Scope[] = ["read", "write", "publish"];
  const refused = /not_found|no site|do not have/i;
  const site = acme.id;
  expect(await ask(acme.user, ["read"], "get_site", { site })).toContain("Acme");
  expect(await ask(other.user, all, "get_site", { site })).toMatch(refused);
  expect(await ask(other.user, all, "read_files", { site, paths: ["index.html"] })).not.toContain(
    "<h1>Acme",
  );
  const draft = { version: 1, expected_draft: 1, expected_live: 1 };
  expect(await ask(other.user, all, "publish_site", { site, ...draft })).toMatch(refused);
  expect(await ask(acme.user, ["read", "write"], "publish_site", { site, ...draft })).toMatch(
    /publish/,
  );
});

test("a hostile page reaches neither the console, nor agents, nor the site next to it", async () => {
  const here = await world();
  const { acme, other, signedIn, services, ports, fetch } = here;
  await services.sites.share(other.user, other.id, { principal: "everyone", role: "viewer" });
  const evil = at("globex");
  const browser = signedIn(acme.user);
  await browser.open(`${at("acme")}/`);
  const rows = () => ports.control.batch([sql`SELECT * FROM sites`, sql`SELECT * FROM activity`]);
  const before = [await rows(), await documents(here, acme)];
  const from = (type: string, body: string): RequestInit => ({
    ...{ method: "POST", headers: { origin: evil, "content-type": type }, body },
  });
  const form = (fields: Record<string, string>) =>
    from("application/x-www-form-urlencoded", `${new URLSearchParams(fields)}`);
  const share = JSON.stringify({ principal: "everyone", role: "owner" });
  const writes = JSON.stringify({
    writes: [{ op: "delete", collection: "notes", id: "first" }],
  });
  const attempts: [url: string, init: RequestInit][] = [
    [`${APP}/sites/${acme.id}`, form({ do: "open" })],
    [`${APP}/sites/${acme.id}`, form({ do: "publish", version: "1", draft: "1", live: "1" })],
    [`${APP}/trash`, form({ site: acme.id })],
    [`${APP}/open/${acme.id}?state=s1`, form({})],
    [`${APP}/sites/${acme.id}/sharing`, from("application/json", share)],
    [`${at("acme")}/_sites/data`, from("application/json", writes)],
    [`${at("acme")}/_sites/data`, from("text/plain", writes)],
    [`${at("acme")}/_sites/signout`, form({})],
  ];
  for (const [url, init] of attempts) {
    const { status } = await browser.once(url, init);
    expect({ url, status }).toEqual({ url, status: 403 });
  }
  expect([await rows(), await documents(here, acme)]).toEqual(before);

  // No page of a site may talk to agents' endpoint, not even to ask whether it may.
  for (const method of ["OPTIONS", "POST"]) {
    const answer = await fetch(new Request(`${APP}/mcp`, { method, headers: { origin: evil } }));
    expect(answer.status).toBe(403);
    expect(answer.headers.get("access-control-allow-origin")).toBeNull();
  }
  // Nor may a script read the console or a private file with the cookies of who looks at it.
  for (const url of [`${APP}/`, `${at("acme")}/`, `${at("acme")}/_sites/data/notes`]) {
    const answer = await browser.once(url, { headers: { origin: evil } });
    expect(answer.headers.get("access-control-allow-origin")).toBeNull();
    expect(answer.headers.get("access-control-allow-credentials")).toBeNull();
  }
  const file = await browser.once(`${at("acme")}/index.html`);
  expect(file.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(file.headers.get("cache-control")).toBe("private, no-cache");
  expect(file.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
  // What is not approved is not in the policy, though site.json asks for it.
  expect(file.headers.get("content-security-policy")).not.toContain("maps.example.org");
});

test("no address of a site reaches site.json, another site or anything outside its files", async () => {
  const here = await world();
  const { acme, other, services, fetch } = here;
  for (const { user, id } of [acme, other])
    await services.sites.share(user, id, { principal: "everyone", role: "viewer" });
  const steps = ["../", "..%2f", "%2e%2e/", "%2e%2e%2f", "..%5c", "..\\", ".%2e/", "%252e%252e/"];
  const to = ["globex/index.html", `${other.id}/index.html`, "site.json", "etc/passwd", ""];
  const paths = steps.flatMap((step) =>
    to.flatMap((target) => [
      `/${step}${target}`,
      `/${step.repeat(8)}${target}`,
      `/index.html/${step.repeat(2)}${target}`,
      `/_sites/${step}${target}`,
    ]),
  );
  const odd = [
    "/site.json",
    "/SITE.JSON",
    "/site%2ejson",
    "//site.json",
    "/./site.json",
    "/%2Fsite.json",
  ];
  const names = [
    "/__proto__",
    "/constructor",
    "/index.html%00.png",
    "/%00",
    "/%",
    "/%ff",
    "/%c0%ae%c0%ae/",
  ];
  for (const path of [...paths, ...odd, ...names, "//globex.localhost:8787/"]) {
    const response = await fetch(new Request(`${at("acme")}${path}`));
    const text = await response.text();
    expect({ path, status: response.status }).toEqual({
      path,
      // Its own first page is what `/../../` is once a browser has read it.
      status: text === "<h1>Acme</h1>" ? 200 : 404,
    });
    expect({ path, leaks: /Globex|maps\.example\.org|"format"/.test(text) }).toEqual({
      path,
      leaks: false,
    });
  }
});

test("another spelling of a guarded address is no way around its guard", async () => {
  const { acme, fetch } = await world();
  const spellings = (path: string) => [
    path.toUpperCase(),
    path.replace(/^\/./, (start) => start.toUpperCase()),
    `/${path}`,
    `${path}/`,
    path.replace(/([a-z])/, (letter) => `%${letter.charCodeAt(0).toString(16)}`),
    path.replace(/\/(?=[^/]*$)/, "//"),
    `/${path.slice(1).replace(/\/(?=[^/]*$)/, "%2f")}`,
    `${path};x`,
    `/x/..${path}`,
  ];
  const guarded: [base: string, path: string, method?: string][] = [
    [APP, "/mcp", "POST"],
    [APP, `/sites/${acme.id}`],
    [APP, `/sites/${acme.id}/sharing`],
    [APP, `/open/${acme.id}`],
    [APP, "/transfer/import", "POST"],
    [APP, "/import"],
    [APP, "/trash"],
    [at("acme"), "/_sites/data/notes"],
    [at("acme"), "/_sites/data/notes/first"],
    [at("acme"), "/_sites/me"],
    [at("acme--draft"), "/index.html"],
  ];
  for (const [base, path, method = "GET"] of guarded)
    for (const spelled of [path, ...spellings(path)]) {
      const response = await fetch(new Request(`${base}${spelled}`, { method }));
      const text = await response.text();
      const { status } = response;
      const isRefused = status === 401 || status === 403 || status === 404 || status === 405;
      const isSignIn = status === 303 || status === 302 || /sign in|signed in/i.test(text);
      expect({ base, spelled, status, ok: isRefused || isSignIn }).toMatchObject({ ok: true });
      expect({ spelled, leaks: text.includes("Acme") }).toEqual({ spelled, leaks: false });
    }
});
