import { LIMITS, Manifest } from "@agent-sites/format";
import { describe, expect, test, vi } from "vitest";
import type { SiteWithRole } from "../src/contracts.ts";
import { all, sql } from "../src/db/sql.ts";
import { purgeTrash } from "../src/sites/index.ts";
import { agentOf, ann, bob, eve, manifest, setup } from "./sites-support.ts";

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

  test("organization and public sites open for strangers but are not theirs", async () => {
    const { sites, newSite } = await setup();
    const site = await newSite();
    const visitor = { kind: "visitor", visitorId: "v1" } as const;
    await sites.setVisibility(ann, site.id, "organization");
    expect((await sites.get(eve, site.id)).role).toBe("viewer");
    await expect(sites.get(visitor, site.id)).rejects.toMatchObject({ code: "not_found" });
    await sites.setVisibility(ann, site.id, "public");
    expect((await sites.get(visitor, site.id)).role).toBe("viewer");
    await expect(sites.get(eve, site.id, "editor")).rejects.toMatchObject({ code: "not_found" });
    expect(await sites.list(eve)).toEqual([]);
    expect(await sites.unchecked.membership(site.id, eve.userId)).toBeNull();
    expect(await sites.unchecked.membership(site.id, ann.userId)).toBe("owner");
    await sites.setVisibility(ann, site.id, "private");
    await expect(sites.get(eve, site.id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("an agent has its person's role, its scopes and its list of sites, and no more", async () => {
    const { sites, newSite, share } = await setup();
    const one = await newSite("One");
    const two = await newSite("Two");
    await share(one.id, bob, "viewer");
    const change = { baseVersion: 1, changes: [{ path: "a.txt", content: "a" }], message: "" };

    const limited = agentOf(ann, { siteIds: [one.id] });
    expect(ids(await sites.list(limited))).toEqual([one.id]);
    await expect(sites.get(limited, two.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(sites.create(limited, { name: "Three" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await sites.setVisibility(ann, two.id, "public");
    await expect(sites.get(limited, two.id)).rejects.toMatchObject({ code: "not_found" });

    await expect(sites.commit(agentOf(bob), one.id, change)).rejects.toMatchObject({
      code: "not_found",
    });
    const reader = agentOf(ann, { scopes: ["read"] });
    await expect(sites.commit(reader, one.id, change)).rejects.toMatchObject({
      details: { missingScope: "write" },
    });
    const writer = agentOf(ann, { scopes: ["read", "write"] });
    expect((await sites.commit(writer, one.id, change)).by.label).toBe("ann via Codex");
    await expect(sites.publish(writer, one.id, 2)).rejects.toMatchObject({
      details: { missingScope: "publish" },
    });
    await expect(sites.trash(writer, one.id)).rejects.toMatchObject({ code: "forbidden" });
  });

  test("agents are sent to the console for what only people may do", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    const agent = agentOf(ann);
    for (const attempt of [
      sites.setVisibility(agent, id, "public"),
      sites.members(agent, id),
      sites.setMember(agent, id, eve.userId, "editor"),
      sites.invite(agent, id, { email: "x@example.com", role: "viewer" }),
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
      by: { origin: "agent", id: "user:u_ann", label: "ann via Codex" },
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

describe("members and invites", () => {
  test("only the owner changes members, and the owner stays", async () => {
    const { sites, newSite, share } = await setup();
    const { id } = await newSite();
    await share(id, bob, "editor");
    expect(await sites.members(bob, id)).toMatchObject([
      { userId: ann.userId, role: "owner" },
      { userId: bob.userId, role: "editor", email: bob.email },
    ]);
    await expect(sites.setMember(bob, id, eve.userId, "viewer")).rejects.toMatchObject({
      code: "not_found",
    });
    for (const role of ["editor", null] as const)
      await expect(sites.setMember(ann, id, ann.userId, role)).rejects.toMatchObject({
        code: "forbidden",
      });
    await expect(sites.setMember(ann, id, bob.userId, "owner")).rejects.toMatchObject({
      code: "invalid",
    });
    await sites.setMember(ann, id, bob.userId, null);
    await expect(sites.get(bob, id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("nobody is put on a site without accepting an invite", async () => {
    const { sites, newSite, share } = await setup();
    const { id } = await newSite();
    const refused = { code: "not_found", message: expect.stringContaining("invite them") };
    for (const role of ["viewer", "editor", null] as const)
      await expect(sites.setMember(ann, id, bob.userId, role)).rejects.toMatchObject(refused);
    await sites.invite(ann, id, { email: bob.email, role: "editor" });
    expect(await sites.unchecked.membership(id, bob.userId)).toBeNull();

    await share(id, bob, "viewer");
    await sites.setMember(ann, id, bob.userId, "editor");
    expect(await sites.unchecked.membership(id, bob.userId)).toBe("editor");
    // Removed while the owner still has the old list open.
    await sites.setMember(ann, id, bob.userId, null);
    await expect(sites.setMember(ann, id, bob.userId, "editor")).rejects.toMatchObject(refused);
    expect(await sites.unchecked.membership(id, bob.userId)).toBeNull();
  });

  test("an invite works once, for seven days, for the invited address only", async () => {
    const { sites, ports, later, newSite } = await setup();
    const { id } = await newSite();
    const invite = async (email: string, role: "editor" | "viewer" = "viewer") => {
      const { url } = await sites.invite(ann, id, { email, role });
      expect(url).toMatch(/^http:\/\/localhost:8787\/invites\/invite_/);
      return url.split("/").at(-1) as string;
    };
    const token = await invite(" Bob@Example.com ", "editor");
    const rows = await all(ports.control, sql`SELECT * FROM invites`);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(await sites.invitation(token)).toEqual({
      siteName: "Beijing trip",
      email: "bob@example.com",
      role: "editor",
    });
    const wrong = await failure(sites.acceptInvite(eve, token));
    expect(wrong.code).toBe("forbidden");
    expect(wrong.message).toMatch(/for bob@example.com, but you are signed in as eve@example.com/);

    const both = await Promise.allSettled([
      sites.acceptInvite({ ...bob, email: "BOB@example.com" }, token),
      sites.acceptInvite(bob, token),
    ]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await sites.get(bob, id)).role).toBe("editor");
    expect(await sites.invitation(token)).toBeNull();

    await sites.acceptInvite(bob, await invite(bob.email, "viewer"));
    await sites.acceptInvite(ann, await invite(ann.email, "viewer"));
    expect((await sites.get(bob, id)).role).toBe("editor");
    expect((await sites.get(ann, id)).role).toBe("owner");

    const late = await invite(eve.email);
    later(7 * 24 * 60);
    expect(await sites.invitation(late)).toBeNull();
    await expect(sites.acceptInvite(eve, late)).rejects.toMatchObject({ code: "not_found" });
  });

  test("a new invite replaces the last one, and removing someone withdraws theirs", async () => {
    const { sites, newSite, share } = await setup();
    const { id } = await newSite();
    await share(id, bob, "viewer");
    const invite = async () =>
      (await sites.invite(ann, id, { email: bob.email, role: "editor" })).url
        .split("/")
        .at(-1) as string;
    const first = await invite();
    const second = await invite();
    expect(await sites.invitation(first)).toBeNull();
    await sites.setMember(ann, id, bob.userId, null);
    await expect(sites.acceptInvite(bob, second)).rejects.toMatchObject({ code: "not_found" });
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
        // Sign-ins to a site end by themselves.
        if (!names.includes("site_id") || name.startsWith("auth_")) continue;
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
    for (const table of ["members", "versions", "activity"])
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
  const { sites, later, newSite, share } = await setup();
  const site = await newSite();
  await share(site.id, bob, "viewer");
  await sites.setMember(ann, site.id, bob.userId, "editor");
  await sites.setMember(ann, site.id, bob.userId, "viewer");
  later(1);
  await sites.setVisibility(ann, site.id, "public");

  const entries = await sites.activity(ann, site.id);
  expect(entries[0]).toMatchObject({
    at: "2027-01-15T08:01:00.000Z",
    by: { origin: "member", label: "ann" },
  });
  expect(entries.map((entry) => entry.action)).toEqual(
    expect.arrayContaining([
      "site.created",
      "version.committed",
      "member.invited",
      "member.joined",
      "member.changed",
      "visibility.changed",
    ]),
  );
  await expect(sites.activity(bob, site.id)).rejects.toMatchObject({ code: "not_found" });
});

test("reports reach the server's admins, and not the people who run the site", async () => {
  const { sites, later, newSite } = await setup();
  const site = await newSite();
  await sites.setVisibility(ann, site.id, "public");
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
  expect(reports[0]?.by.id).toBe("user:u_eve");
  expect(reports[1]).toEqual({
    at: "2027-01-15T08:00:00.000Z",
    by: { origin: "visitor", id: "visitor:v", label: "Visitor" },
    action: "reported",
    detail: { reason: "spam", path: "/" },
    site: { id: site.id, name: site.name, slug: site.slug },
  });
  await expect(sites.reports(bob)).rejects.toMatchObject({ code: "forbidden" });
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
