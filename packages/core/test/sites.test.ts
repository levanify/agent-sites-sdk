import { LIMITS, Manifest } from "@agent-sites/format";
import { describe, expect, test, vi } from "vitest";
import { asAgent } from "../src/actors.ts";
import type { SiteWithRole } from "../src/contracts.ts";
import { all, sql } from "../src/db/sql.ts";
import { isPublic } from "../src/sites/access.ts";
import { purgeTrash } from "../src/sites/index.ts";
import { actor } from "./crowd.ts";
import { acme, agentOf, ann, bob, eve, gus, manifest, member, setup } from "./sites-support.ts";

const ids = (sites: SiteWithRole[]) => sites.map((site) => site.id);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (error) => error,
  );

describe("who can open a site", () => {
  test("missing and not permitted look the same", async () => {
    const { sites, newSite, share } = await setup();
    const site = await newSite();
    await share(site.id, bob, "viewer");
    const missing = await failure(sites.get(bob, "site_nope"));
    const hidden = await failure(sites.get(eve, site.id));
    const tooLow = await failure(sites.get(bob, site.id, "editor"));
    const missingEditor = await failure(sites.get(bob, "site_nope", "editor"));
    const same = (error: Error) => error.message.replace(site.id, "X").replace("site_nope", "X");
    expect([missing.code, hidden.code, tooLow.code]).toEqual(Array(3).fill("not_found"));
    expect(same(hidden)).toBe(same(missing));
    expect(same(tooLow)).toBe(same(missingEditor));
    expect((await sites.get(bob, site.slug)).role).toBe("viewer");
  });

  test("a public site is open to everybody, and its project still to nobody else", async () => {
    const { context, sites, newSite, open } = await setup();
    const site = await newSite();
    const visible = async () => (await sites.get(ann, site.id)).visibility;
    expect(await visible()).toBe("private");
    await sites.share(ann, site.id, { principal: `organization:${acme}`, role: "viewer" });
    expect(await visible()).toBe("organization");
    await open(site.id);
    expect(await visible()).toBe("public");
    for (const stranger of [gus, { kind: "visitor", visitorId: "v1" }] as const)
      await expect(sites.get(stranger, site.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await sites.list(gus)).toEqual([]);
    const found = await sites.unchecked.find(site.id);
    expect(found && (await isPublic(context.people, found))).toBe(true);
  });

  test("a site is public only while its organization allows that", async () => {
    const { context, people, sites, newSite, open } = await setup();
    const { id } = await newSite();
    people.setRules(acme, { sharePublicly: false });
    await expect(open(id)).rejects.toMatchObject({ code: "forbidden" });
    people.setRules(acme, { sharePublicly: true });
    await open(id);
    people.setRules(acme, { sharePublicly: false });
    const found = await sites.unchecked.find(id);
    expect(found && (await isPublic(context.people, found))).toBe(false);
    expect((await sites.get(ann, id)).visibility).toBe("private");
  });

  test("a site can be shared with a person, a group and an organization", async () => {
    const { people, sites, newSite } = await setup();
    const { id } = await newSite();
    const roles = async () =>
      Promise.all(
        [bob, eve, gus].map(async ({ userId }) =>
          sites.get(await actor(people, userId), id).then(
            ({ role }) => role,
            () => null,
          ),
        ),
      );
    await sites.share(ann, id, { principal: member(bob), role: "viewer" });
    expect(await roles()).toEqual(["viewer", null, null]);
    const group = people.group("Designers", acme, eve.userId);
    await sites.share(ann, id, { principal: group, role: "editor" });
    expect(await roles()).toEqual(["viewer", "editor", null]);
    // The strongest of several counts.
    await sites.share(ann, id, { principal: `organization:${acme}`, role: "editor" });
    expect(await roles()).toEqual(["editor", "editor", null]);
    expect(ids(await sites.list(bob))).toEqual([id]);

    // Whoever leaves the organization loses all that came from it.
    people.leave(eve.userId, acme);
    expect(await roles()).toEqual(["editor", null, null]);
    expect(await sites.list(await actor(people, eve.userId))).toEqual([]);
  });

  test("somebody with very many groups still sees everything", async () => {
    const { people, sites, newSite } = await setup();
    const { id } = await newSite();
    for (let n = 0; n < 250; n++) people.group(`Group ${n}`, acme, bob.userId);
    const last = people.group("Last", acme, bob.userId);
    await sites.share(ann, id, { principal: last, role: "viewer" });
    await sites.share(ann, id, { principal: member(bob), role: "editor" });
    const list = await sites.list(await actor(people, bob.userId));
    expect(list.map((site) => [site.id, site.role])).toEqual([[id, "editor"]]);
  });

  test("an agent has its person's role and its scopes, and no more", async () => {
    const { sites, newSite, share } = await setup();
    const { id } = await newSite();
    await share(id, bob, "viewer");
    const change = { baseVersion: 1, changes: [{ path: "a.txt", content: "a" }], message: "" };
    await expect(sites.commit(agentOf(bob), id, change)).rejects.toMatchObject({
      code: "not_found",
    });
    const reader = agentOf(ann, { scopes: ["read"] });
    await expect(sites.commit(reader, id, change)).rejects.toMatchObject({
      details: { missingScope: "write" },
    });
    await expect(sites.create(reader, { name: "x" })).rejects.toMatchObject({
      details: { missingScope: "write" },
    });
    const writer = agentOf(ann, { scopes: ["read", "write"] });
    expect((await sites.commit(writer, id, change)).by.label).toBe("ann via Codex");
    for (const attempt of [
      () => sites.publish(writer, id, 2),
      () => sites.trash(writer, id),
      () => sites.rename(writer, id, { slug: "elsewhere" }),
    ])
      await expect(attempt()).rejects.toMatchObject({ details: { missingScope: "publish" } });
  });

  test("an agent of one organization sees nothing of another, nor what is personal", async () => {
    const { people, sites } = await setup();
    const other = people.organization("Other");
    people.join(ann.userId, other);
    const now = await actor(people, ann.userId);
    const [here, there, own] = [
      await sites.create(now, { name: "Here", organization: acme }),
      await sites.create(now, { name: "There", organization: other }),
      await sites.create(now, { name: "Own", organization: null }),
    ];
    const agentIn = async (organization: string | null) => {
      const token = people.allow(ann.userId, { organization });
      const request = new Request("http://localhost:8787/mcp", {
        headers: { authorization: `Bearer ${token}` },
      });
      const identity = await people.agent(request);
      if (identity instanceof Response) throw new Error("refused");
      return asAgent(identity);
    };
    const inAcme = await agentIn(acme);
    expect(ids(await sites.list(inAcme))).toEqual([here.id]);
    for (const { id } of [there, own])
      await expect(sites.get(inAcme, id)).rejects.toMatchObject({ code: "not_found" });
    expect(await sites.create(inAcme, { name: "New" })).toMatchObject({ organization: acme });
    const alone = await agentIn(null);
    expect(ids(await sites.list(alone))).toEqual([own.id]);
    expect(await sites.create(alone, { name: "Mine" })).toMatchObject({ organization: null });
  });

  test("whoever is in several organizations says whose site it is", async () => {
    const { people, sites } = await setup();
    const other = people.organization("Other");
    people.join(ann.userId, other);
    const now = await actor(people, ann.userId);
    await expect(sites.create(now, { name: "x" })).rejects.toMatchObject({ code: "invalid" });
    await expect(sites.create(now, { name: "x", organization: "org_nope" })).rejects.toThrow();
    const own = await sites.create(now, { name: "x", organization: null });
    expect(own.shares).toEqual([{ principal: `person:${ann.userId}`, role: "owner" }]);
    const shared = await sites.create(now, { name: "y", organization: other });
    expect(shared.shares).toEqual([{ principal: `member:${other}:${ann.userId}`, role: "owner" }]);
  });

  test("agents are sent to the console for what only people may do", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    const agent = agentOf(ann);
    for (const attempt of [
      sites.share(agent, id, { principal: "everyone", role: "viewer" }),
      sites.share(agent, id, { principal: member(eve), role: "editor" }),
      sites.unshare(agent, id, member(ann)),
      sites.setHostApproval(agent, id, "tiles.example.com", true),
    ])
      await expect(attempt).rejects.toMatchObject({
        code: "forbidden",
        details: { consoleUrl: `http://localhost:8787/sites/${id}` },
      });
  });
});

describe("names and addresses", () => {
  test("a name gives a usable, unique address in any script", async () => {
    const { sites } = await setup();
    const slug = async (name: string) => (await sites.create(ann, { name })).slug;
    expect(await slug("Đà Nẵng & Huế!")).toBe("da-nang-hue");
    expect(await slug("Beijing  --  Trip")).toBe("beijing-trip");
    expect(await slug("Beijing trip")).toMatch(/^beijing-trip-[a-z0-9]{6}$/);
    expect(await slug("北京之旅")).toMatch(/^site-[a-z0-9]{6}$/);
    expect(await slug("Admin")).toMatch(/^admin-[a-z0-9]{6}$/);
    expect((await slug(`${"a".repeat(39)} ${"b".repeat(50)}`)).length).toBeLessThanOrEqual(40);
    const site = await sites.create(ann, { name: "Plain" });
    expect(site).toMatchObject({
      draftVersion: 0,
      liveVersion: null,
      visibility: "private",
      lastChange: null,
      url: "http://plain.localhost:8787",
      draftUrl: "http://plain--draft.localhost:8787",
    });
  });

  test("a chosen address must be allowed and free", async () => {
    const { sites } = await setup();
    for (const slug of ["ab", "-abc", "abc-", "a--b", "Abc", "a_b", "www", "x".repeat(41)])
      await expect(sites.create(ann, { name: "x", slug })).rejects.toMatchObject({
        code: "invalid",
      });
    const site = await sites.create(ann, { name: "Mine", slug: "mine" });
    await sites.create(bob, { name: "Other", slug: "other" });
    await expect(sites.create(bob, { name: "x", slug: "mine" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(sites.rename(ann, site.id, { slug: "other" })).rejects.toMatchObject({
      code: "conflict",
    });
    const renamed = await sites.rename(ann, site.id, { name: "New", slug: "newer" });
    expect(renamed).toMatchObject({ name: "New", slug: "newer" });
    expect(await sites.unchecked.find("mine")).toBeNull();
    expect((await sites.unchecked.find("newer"))?.id).toBe(site.id);
  });
});

describe("commit", () => {
  test("two commits from the same version: one wins, the other learns the current one", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    const commit = (content: string) =>
      sites.commit(ann, id, {
        baseVersion: 1,
        changes: [{ path: "a.txt", content }],
        message: content,
      });
    const results = await Promise.allSettled([commit("one"), commit("two")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((result) => result.status === "rejected");
    expect(lost?.reason).toMatchObject({ code: "conflict", details: { currentVersion: 2 } });
    await expect(commit("three")).rejects.toMatchObject({ details: { currentVersion: 2 } });
    expect((await sites.history(ann, id)).map((version) => version.number)).toEqual([2, 1]);
  });

  test("edits, deletions and untouched files", async () => {
    const { sites, ports, newSite } = await setup();
    const { id } = await newSite();
    const stored: string[] = [];
    const put = ports.blobs.put;
    ports.blobs.put = async (key, bytes) => {
      stored.push(key);
      await put(key, bytes);
    };
    const version = await sites.commit(agentOf(ann), id, {
      baseVersion: 1,
      changes: [
        {
          path: "index.html",
          edits: [
            { oldText: "Hello", newText: "$& there" },
            { oldText: "there", newText: "all" },
          ],
        },
      ],
      message: "greet",
    });
    const entry = version.files["index.html"];
    expect(entry && text(await sites.unchecked.readFile(id, entry))).toBe("<h1>$& all</h1>");
    expect(stored).toEqual([`${id}/${entry?.hash}`]);
    expect((await sites.get(ann, id)).lastChange).toEqual({
      by: { origin: "agent", id: `user:${ann.userId}`, label: "ann via Codex" },
      at: version.createdAt,
    });

    const smaller = await sites.commit(ann, id, {
      baseVersion: 2,
      changes: [{ path: "index.html", delete: true }],
      message: "",
    });
    expect(Object.keys(smaller.files)).toEqual(["site.json"]);
    expect(Object.keys((await sites.unchecked.version(id, 1)).files)).toEqual([
      "site.json",
      "index.html",
    ]);
  });

  test("an edit that is not exact says how often the text was found and what to do", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    const edit = (oldText: string) =>
      failure(
        sites.commit(ann, id, {
          baseVersion: 1,
          changes: [{ path: "index.html", edits: [{ oldText, newText: "x" }] }],
          message: "",
        }),
      );
    expect((await edit("h1")).message).toMatch(/index.html, edit 1.*found 2 times.*Add the lines/);
    expect((await edit("Bye")).message).toMatch(/found 0 times.*Read the file again/);
    expect((await sites.get(ann, id)).draftVersion).toBe(1);
  });

  test("refuses trees that are not a site", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    const attempt = async (
      changes: Parameters<typeof sites.commit>[2]["changes"],
      replaceAll = false,
    ) => {
      const { code, message } = await failure(
        sites.commit(ann, id, { baseVersion: 1, changes, message: "", replaceAll }),
      );
      return `${code}: ${message}`;
    };
    const file = (path: string, content: string | Uint8Array = "x") => ({ path, content });
    expect(await attempt([])).toMatch(/^invalid: There is nothing/);
    expect(await attempt([], true)).toMatch(/^invalid: A site needs a site.json/);
    expect(await attempt([file("a"), file("a")])).toMatch(/changed twice/);
    expect(await attempt([file("Index.html")])).toMatch(/"index.html" and "Index.html"/);
    expect(await attempt([file("index.html/a")])).toMatch(/cannot also be the folder/);
    expect(await attempt([file("../a")])).toMatch(/^invalid: The path "..\/a"/);
    expect(await attempt([file("_sites/me")])).toMatch(/reserved/);
    expect(await attempt([{ path: "no.txt", delete: true }])).toMatch(/not in the version/);
    expect(await attempt([file("big", new Uint8Array(LIMITS.fileBytes + 1))])).toMatch(/^limit:/);
    const large = manifest({ description: "x".repeat(LIMITS.manifestBytes) });
    expect(await attempt([file("site.json", large)])).toMatch(
      new RegExp(`^limit: "site.json" is \\d+ bytes; it can have at most ${LIMITS.manifestBytes}`),
    );
    const many = Array.from({ length: LIMITS.filesPerSite }, (_, i) => file(`f/${i}`));
    expect(await attempt(many)).toMatch(/^limit: The site would have 2002 files/);
    const bad = await attempt([
      file("site.json", manifest({ hosts: ["localhost"], sources: { s: { url: "x" } } })),
    ]);
    expect(bad).toMatch(/sources\.s\.url: use an https.*\n.*\n.*hosts\.0/);
  });

  test("refuses schedules the host cannot run, naming every one", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    const source = { url: "https://api.example.com/x", into: "stops" };
    const content = manifest({
      collections: { stops: {} },
      sources: {
        often: { ...source, schedule: "* * * * *" },
        wrong: { ...source, schedule: "every day" },
        fine: { ...source, schedule: "0 6 * * *" },
      },
    });
    const error = await failure(
      sites.commit(ann, id, {
        baseVersion: 1,
        changes: [{ path: "site.json", content }],
        message: "",
      }),
    );
    expect(error.code).toBe("invalid");
    expect(error.details.problems).toEqual([
      expect.stringMatching(/^site.json at sources.often: /),
      expect.stringMatching(/^site.json at sources.wrong: /),
    ]);
  });

  test("a path that is also a JavaScript word is only a file when it was committed", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    expect((await sites.unchecked.version(id, 1)).files.constructor).toBeUndefined();
    const { files } = await sites.commit(ann, id, {
      baseVersion: 1,
      changes: [{ path: "__proto__", content: "x" }],
      message: "",
    });
    expect(Object.keys(files)).toContain("__proto__");
  });
});

test("publish reports access, hosts and secrets still to settle; an old version rolls back", async () => {
  const { sites, ports, newSite } = await setup();
  const sources = async () =>
    (await all<{ name: string }>(ports.control, sql`SELECT name FROM sources`)).map(
      ({ name }) => name,
    );
  const { id } = await newSite();
  const header = { Authorization: "Bearer {{secret:TOKEN}} {{secret:OTHER}}" };
  await sites.commit(ann, id, {
    baseVersion: 1,
    message: "",
    changes: [
      {
        path: "site.json",
        content: manifest({
          collections: { stops: { access: { read: "anyone" } } },
          sources: { s: { url: "https://api.example.com/x", headers: header, into: "stops" } },
          hosts: ["a.example.com", "b.example.com"],
        }),
      },
    ],
  });
  await sites.setHostApproval(ann, id, "a.example.com", true);
  await expect(sites.setHostApproval(ann, id, "*; script-src *", true)).rejects.toMatchObject({
    code: "invalid",
  });
  await ports.control.batch([
    sql`INSERT INTO secrets (site_id, name, host, ciphertext, created_at) VALUES (${id}, 'TOKEN', 'h', 'c', 't')`,
  ]);
  const result = await sites.publish(agentOf(ann), id, 2);
  expect(result).toMatchObject({
    version: 2,
    site: { liveVersion: 2 },
    hostsAwaitingApproval: ["b.example.com"],
    secretsMissing: ["OTHER"],
    consoleUrl: `http://localhost:8787/sites/${id}`,
  });
  expect(result.access[0]).toMatch(/^stops: anyone who can open the site can read/);
  expect(await sources()).toEqual(["s"]);

  await sites.publish(ann, id, 1);
  expect((await sites.history(ann, id)).map((version) => version.live)).toEqual([false, true]);
  expect(await sources()).toEqual([]);
  await expect(sites.publish(ann, id, 9)).rejects.toMatchObject({ code: "not_found" });
});

test("a server that stops while publishing never leaves a version live without its sources", async () => {
  const { sites, ports, newSite } = await setup();
  const { id } = await newSite();
  const source = { url: "https://api.example.com/", into: "stops", schedule: "0 9 * * *" };
  await sites.commit(ann, id, {
    baseVersion: 1,
    message: "",
    changes: [
      {
        path: "site.json",
        content: manifest({ collections: { stops: {} }, sources: { weather: source } }),
      },
    ],
  });
  const { control } = ports;
  const { batch } = control;
  control.batch = async (statements) => {
    const results = await batch(statements);
    if (statements.some(({ sql }) => sql.includes("live_version")))
      control.batch = async () => {
        throw new Error("the server stopped");
      };
    return results;
  };
  await sites.publish(ann, id, 2).catch(() => {});
  control.batch = batch;

  expect((await sites.get(ann, id)).liveVersion).toBe(2);
  expect(await all(control, sql`SELECT name FROM sources WHERE site_id = ${id}`)).toEqual([
    { name: "weather" },
  ]);
});

describe("sharing", () => {
  test("only an owner shares, and somebody always owns it", async () => {
    const { sites, newSite, share } = await setup();
    const { id } = await newSite();
    await share(id, bob, "editor");
    const own = { principal: member(eve), role: "owner" } as const;
    await expect(sites.share(bob, id, own)).rejects.toMatchObject({ code: "not_found" });
    for (const attempt of [
      () => sites.unshare(ann, id, member(ann)),
      () => sites.share(ann, id, { principal: member(ann), role: "editor" }),
    ])
      await expect(attempt()).rejects.toMatchObject({ code: "conflict" });
    await expect(
      sites.share(ann, id, { principal: "everyone", role: "editor" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await sites.share(ann, id, own);
    await sites.unshare(eve, id, member(ann));
    await expect(sites.get(ann, id)).rejects.toMatchObject({ code: "not_found" });
    await sites.unshare(eve, id, member(bob));
    await expect(sites.get(bob, id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("two owners who remove each other at once leave one", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    await sites.share(ann, id, { principal: member(bob), role: "owner" });
    const both = await Promise.allSettled([
      sites.unshare(ann, id, member(bob)),
      sites.unshare(bob, id, member(ann)),
    ]);
    expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  test("a guest from outside gets in with an invitation, while the organization allows it", async () => {
    const { people, sites, newSite } = await setup();
    const { id } = await newSite();
    const { listed } = await people.call("invite", {
      ...{ person: ann.userId, organization: acme, email: gus.identity.person.email },
      ...{ about: "Beijing trip", returnTo: `http://localhost:8787/sites/${id}` },
    });
    await sites.share(ann, id, { principal: listed.principal, role: "editor" });
    const role = async () =>
      sites.get(await actor(people, gus.userId), id).then(
        (site) => site.role,
        () => null,
      );
    expect(await role()).toBeNull();
    people.accept(listed.principal, gus.userId);
    expect(await role()).toBe("editor");
    people.setRules(acme, { shareOutside: false });
    expect(await role()).toBeNull();
  });
});

describe("trash", () => {
  test("a trashed site is gone, keeps its address, and comes back within 30 days", async () => {
    const { sites, later, newSite, share } = await setup();
    const { id, slug } = await newSite();
    await share(id, bob, "editor");
    await expect(sites.trash(bob, id)).rejects.toMatchObject({ code: "not_found" });
    await sites.trash(ann, id);
    await expect(sites.get(ann, id)).rejects.toMatchObject({ code: "not_found" });
    expect(await sites.unchecked.find(slug)).toBeNull();
    expect(await sites.list(ann)).toEqual([]);
    expect(ids(await sites.listTrash(ann))).toEqual([id]);
    expect(await sites.listTrash(bob)).toEqual([]);
    await expect(sites.create(eve, { name: "x", slug })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(sites.restore(bob, id)).rejects.toMatchObject({ code: "not_found" });
    later(29 * 24 * 60);
    expect(await sites.restore(ann, id)).toMatchObject({ id, draftVersion: 1, role: "owner" });
    expect((await sites.get(bob, id)).role).toBe("editor");
  });

  test("sites that cannot be purged do not hold up the others", async () => {
    const { context, ports, sites, later, newSite } = await setup();
    const stuck: string[] = [];
    for (let i = 0; i < 12; i++) stuck.push((await newSite(`Stuck ${i}`)).id);
    const fine = await newSite("Fine");
    for (const id of [...stuck, fine.id]) {
      await sites.trash(ann, id);
      later(1);
    }
    later(30 * 24 * 60);
    const remove = ports.blobs.delete;
    ports.blobs.delete = async (keys) => {
      if (stuck.some((id) => keys[0]?.startsWith(id))) throw new Error("storage is down");
      return remove(keys);
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let purged = 0;
    for (let tick = 0; tick < 40; tick++) purged += await purgeTrash(context);
    log.mockRestore();
    expect(purged).toBe(1);
  });

  test("a purge leaves nothing of the site in any table", async () => {
    const { context, ports, sites, later, newSite } = await setup();
    const { id } = await newSite();
    const { control } = ports;
    const kept: string[] = [];
    // A row in every table that has a `site_id`, so that a table added later is covered as well.
    for (const db of new Set([control, ports.siteData(id)]))
      for (const { name } of await all<{ name: string }>(
        db,
        sql`SELECT name FROM sqlite_master WHERE type = 'table'`,
      )) {
        const [columns] = await db.batch([{ sql: `PRAGMA table_info(${name})` }]);
        const names = columns?.rows.map((column) => String(column.name)) ?? [];
        if (!names.includes("site_id")) continue;
        const where = `FROM ${name} WHERE site_id = '${id}'`;
        const values = names.map((column) => (column === "site_id" ? `'${id}'` : "'1'"));
        await db.batch([
          {
            sql: `INSERT INTO ${name} (${names.join(", ")})
              SELECT ${values.join(", ")} WHERE NOT EXISTS (SELECT 1 ${where})`,
          },
        ]);
        kept.push(where);
      }
    expect(kept.length).toBeGreaterThan(8);
    await sites.trash(ann, id);
    later(30 * 24 * 60);
    expect(await purgeTrash(context)).toBe(1);
    for (const where of kept)
      for (const db of [control, ports.siteData(id)]) {
        const table = where.split(" ")[1] as string;
        const known = await all(db, sql`SELECT 1 FROM sqlite_master WHERE name = ${table}`);
        if (known.length) expect(await all(db, { sql: `SELECT 1 ${where}` }), table).toEqual([]);
      }
  });

  test("after 30 days the site, its files and its documents are deleted, and only those", async () => {
    const { context, ports, sites, later, newSite } = await setup();
    const gone = await newSite("Gone");
    const kept = await newSite("Kept");
    const { data } = context.services;
    const notes = (siteId: string) => ({
      siteId,
      manifest: Manifest.parse({ format: 1, name: "x", collections: { notes: {} } }),
      actor: ann,
      membership: "owner" as const,
    });
    for (const { id } of [gone, kept])
      await data.write(notes(id), [{ op: "create", collection: "notes", data: {} }]);
    const entry = (await sites.unchecked.version(gone.id, 1)).files["index.html"];
    if (!entry) throw new Error("no index.html");
    await sites.trash(ann, gone.id);
    expect(await purgeTrash(context)).toBe(0);
    later(30 * 24 * 60);
    await expect(sites.restore(ann, gone.id)).rejects.toMatchObject({ code: "not_found" });

    const remove = ports.blobs.delete;
    ports.blobs.delete = async () => {
      throw new Error("storage is down");
    };
    expect(await purgeTrash(context)).toBe(0);
    ports.blobs.delete = remove;
    expect(await purgeTrash(context)).toBe(1);

    await expect(sites.unchecked.readFile(gone.id, entry)).rejects.toMatchObject({
      code: "upstream",
    });
    expect(await sites.unchecked.readFile(kept.id, entry)).toBeTruthy();
    expect((await data.query(notes(gone.id), "notes", {})).total).toBe(0);
    expect((await data.query(notes(kept.id), "notes", {})).total).toBe(1);
    for (const table of ["shares", "versions", "activity"])
      expect(
        await all(ports.control, {
          sql: `SELECT * FROM ${table} WHERE site_id = ?`,
          params: [gone.id],
        }),
      ).toEqual([]);
    expect((await sites.create(eve, { name: "x", slug: gone.slug })).slug).toBe(gone.slug);
  });
});

test("activity is for editors", async () => {
  const { sites, later, newSite, share, open } = await setup();
  const site = await newSite();
  await share(site.id, bob, "editor");
  await sites.unshare(ann, site.id, member(bob));
  await share(site.id, bob, "viewer");
  later(1);
  await open(site.id);

  const entries = await sites.activity(ann, site.id);
  expect(entries[0]).toMatchObject({
    at: "2027-01-15T08:01:00.000Z",
    by: { origin: "member", label: "ann" },
  });
  expect(entries.map(({ action }) => action).sort()).toEqual([
    ...["sharing.changed", "sharing.changed", "sharing.changed", "sharing.changed"],
    ...["site.created", "version.committed"],
  ]);
  expect(entries[0]?.detail).toEqual({ principal: "everyone", name: "Everyone", role: "viewer" });
  expect(entries.map(({ detail }) => detail)).toContainEqual({
    ...{ principal: member(bob), name: "bob", role: null },
  });
  await expect(sites.activity(bob, site.id)).rejects.toMatchObject({ code: "not_found" });
});

test("reports reach the admins of its organization, and not the people who run the site", async () => {
  const { people, sites, later, newSite, open } = await setup();
  const site = await newSite();
  await open(site.id);
  const before = await sites.activity(ann, site.id);
  await sites.unchecked.record(site.id, { kind: "visitor", visitorId: "v" }, "reported", {
    reason: "spam",
    path: "/",
  });
  later(1);
  await sites.unchecked.record(site.id, eve, "reported", { reason: "rude", path: "/" });
  expect(await sites.activity(ann, site.id)).toEqual(before);

  const reports = await sites.reports(ann);
  expect(reports).toHaveLength(2);
  expect(reports[0]?.by.id).toBe(`user:${eve.userId}`);
  expect(reports[1]).toEqual({
    at: "2027-01-15T08:00:00.000Z",
    by: { origin: "visitor", id: "visitor:v", label: "Visitor" },
    action: "reported",
    detail: { reason: "spam", path: "/" },
    site: { id: site.id, name: site.name, slug: site.slug },
  });
  await expect(sites.reports(bob)).rejects.toMatchObject({ code: "forbidden" });
  // The admin of another organization hears nothing of it.
  people.join(gus.userId, people.organization("Other"), "admin");
  expect(await sites.reports(await actor(people, gus.userId))).toEqual([]);
});

test("a flood of reports about one site leaves the others in the admin's list", async () => {
  const { sites, later, newSite } = await setup();
  const quiet = await newSite("Quiet");
  const loud = await newSite("Loud");
  const visitor = { kind: "visitor", visitorId: "v" } as const;
  await sites.unchecked.record(quiet.id, visitor, "reported", { reason: "phishing", path: "/" });
  for (let n = 1; n <= 210; n++) {
    later(1);
    await sites.unchecked.record(loud.id, visitor, "reported", {
      reason: `spam ${n}`,
      path: "/",
    });
  }
  const reports = await sites.reports(ann);
  expect(reports.map(({ detail }) => detail.reason)).toEqual([
    ...["spam 210", "spam 209", "spam 208", "spam 207", "spam 206"],
    "phishing",
  ]);
});

test("list reads all sites with their last change in one query", async () => {
  const { ports, sites, newSite } = await setup();
  for (const name of ["One", "Two", "Three"]) await newSite(name);
  let batches = 0;
  const batch = ports.control.batch;
  ports.control.batch = (statements) => {
    batches++;
    return batch(statements);
  };
  const list = await sites.list(ann);
  expect(list.map((site) => site.lastChange?.by.label)).toEqual(["ann", "ann", "ann"]);
  expect(batches).toBe(1);
});
