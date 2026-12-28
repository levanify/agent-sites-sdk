import { LIMITS, Manifest } from "@agent-sites/format";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { atLeast } from "../src/actors.ts";
import type {
  Actor,
  DocumentData,
  Role,
  Services,
  SitesService,
  SiteWithRole,
  UncheckedSites,
  Version,
  Write,
} from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import { all, sql } from "../src/db/sql.ts";
import { SiteError } from "../src/errors.ts";
import type { Context } from "../src/platform.ts";
import type { Outbound } from "../src/ports.ts";
import { createActivity } from "../src/sites/activity.ts";
import { createSources } from "../src/sources/index.ts";
import { publishSources, scheduleProblem } from "../src/sources/schedule.ts";
import { createWebhooks } from "../src/webhooks/index.ts";
import { fake, type TestPorts, testConfig, testPorts } from "./support.ts";

const owner: Actor = {
  kind: "user",
  userId: "u1",
  name: "Long",
  email: "long@example.com",
  guest: false,
};
const editor: Actor = { ...owner, userId: "u2" };
const viewer: Actor = { ...owner, userId: "u3" };
const agent = (scopes: ("read" | "write")[]): Actor => ({
  ...owner,
  kind: "agent",
  clientId: "c1",
  clientName: "Codex",
  scopes,
  siteIds: null,
});
const ROLES: Record<string, Role> = { u1: "owner", u2: "editor", u3: "viewer" };
const URL_A = "https://api.example.com/data";

let ports: TestPorts;
let context: Context;
let manifests: Record<string, Manifest>;
let writes: Write[][];
let requests: Request[];
let respond: Outbound;

const json = (value: unknown, init?: ResponseInit) => Response.json(value, init);
const later = (ms: number) => {
  ports.clock = new Date(ports.clock.getTime() + ms);
};
const MINUTE = 60_000;

function manifest(sources: Record<string, object>): Manifest {
  return Manifest.parse({ format: 1, name: "Trip", collections: { items: {} }, sources });
}

const publish = (siteId: string, published: Manifest) =>
  ports.control.batch(publishSources(siteId, published, ports.now()));

/** A published site with the given sources. */
async function site(id: string, sources: Record<string, object>, trashed = false) {
  manifests[id] = manifest(sources);
  const at = ports.now().toISOString();
  await ports.control.batch([
    sql`INSERT INTO sites (id, slug, name, owner_id, visibility, draft_version, live_version, created_at, updated_at, trashed_at)
      VALUES (${id}, ${id}, ${id}, 'u1', 'private', 1, 1, ${at}, ${at}, ${trashed ? at : null})`,
  ]);
  await publish(id, manifests[id]);
}

const activity = async () => {
  const rows = await all<{ action: string; detail: string }>(
    ports.control,
    sql`SELECT action, detail FROM activity ORDER BY rowid`,
  );
  return rows.map(({ action, detail }) => ({ action, detail: JSON.parse(detail) }));
};
const documents = async (siteId = "s1") => {
  const rows = await all<{ id: string; data: string; author_id: string; rev: number }>(
    ports.siteData(siteId),
    sql`SELECT * FROM documents WHERE site_id = ${siteId} ORDER BY id`,
  );
  return rows.map((row) => ({ ...row, data: JSON.parse(row.data) as DocumentData }));
};
const status = async (name = "feed", siteId = "s1") => {
  const found = (await context.services.sources.status(owner, siteId)).find((s) => s.name === name);
  if (!found) throw new Error("no such source");
  return found;
};
const refresh = (name = "feed", actor: Actor = owner) =>
  context.services.sources.refresh(actor, "s1", name);

beforeEach(async () => {
  requests = [];
  writes = [];
  manifests = {};
  respond = async () => json({ ok: true });
  ports = await testPorts(async (request) => {
    requests.push(request);
    return respond(request);
  });
  context = {
    ports,
    access: null,
    config: { ...testConfig, appOrigin: "https://app.test.dev", sitesHost: "sites.test.dev" },
    services: {} as Services,
  };
  const { services } = context;
  services.sources = createSources(context);
  services.webhooks = createWebhooks(context);
  services.sites = fake<SitesService>({
    async get(actor, siteId, minimum = "viewer") {
      const role = actor.kind === "system" ? "owner" : "userId" in actor && ROLES[actor.userId];
      if (!manifests[siteId] || !role || !atLeast(role, minimum))
        throw new SiteError("not_found", "no such site");
      return { id: siteId, role, liveVersion: 1, draftVersion: 1 } as SiteWithRole;
    },
    unchecked: fake<UncheckedSites>({
      version: async (siteId) => ({ manifest: manifests[siteId] }) as Version,
      record: createActivity(context).record,
    }),
  });
  services.data = createData(context);
  const { write } = services.data;
  services.data.write = (ctx, batch) => {
    writes.push(batch);
    return write(ctx, batch);
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const snapshot = { url: URL_A, into: "items" };
const rows = { url: URL_A, into: "items", mode: "rows", items: "data.list", key: "id" };

// Mapping and storing -------------------------------------------------------------------------

test("a snapshot is stored as one document, and the same data again is not a write", async () => {
  await site("s1", { feed: snapshot });
  respond = async () => json([1, { a: 1, b: 2 }]);
  expect(await refresh()).toMatchObject({ state: "ok", message: "Fetched and stored." });
  later(MINUTE);
  respond = async () => json([1, { b: 2, a: 1 }]);
  expect((await refresh()).message).toBe("Fetched. Nothing changed.");
  expect(await documents()).toMatchObject([
    {
      id: "latest",
      rev: 1,
      author_id: "source:feed",
      data: { value: [1, { a: 1, b: 2 }], fetchedAt: "2027-01-15T08:00:00.000Z" },
    },
  ]);
});

test("a snapshot too big for one document says to use rows", async () => {
  await site("s1", { feed: snapshot });
  respond = async () => json("x".repeat(LIMITS.documentBytes));
  const result = await refresh();
  expect(result.state).toBe("failed");
  expect(result.message).toContain('"rows"');
  expect(await documents()).toEqual([]);
});

test("rows are picked, keyed safely and updated only where they differ", async () => {
  const fields = { name: "info.name", missing: "info.nope" };
  await site("s1", { feed: { ...rows, fields } });
  const list = [
    { id: 7, info: { name: "Seven" } },
    { id: "a/b", info: { name: "Slash" } },
    { id: "a b", info: { name: "Space" } },
    "text",
    { info: {} },
    { id: 7, info: { name: "Repeat" } },
  ];
  respond = async () => json({ data: { list } });
  const first = await refresh();
  expect(first.message).toContain("3 rows: 3 new or changed, 0 deleted. Skipped 3");
  const stored = await documents();
  expect(stored.map((d) => d.data.name).sort()).toEqual(["Seven", "Slash", "Space"]);
  expect(stored[0]).toMatchObject({ id: "7", data: { name: "Seven" } });
  for (const { id } of stored) expect(id).toMatch(/^[A-Za-z0-9-]+$/);

  later(MINUTE);
  (list[1] as { info: object }).info = { name: "Changed" };
  expect((await refresh()).message).toContain("1 new or changed, 0 deleted");
  expect((await documents()).map((d) => d.id)).toEqual(stored.map((d) => d.id));
});

test("prune deletes only what this source created", async () => {
  await site("s1", { feed: rows, other: { ...rows, prune: false } });
  const write = (id: string, actor: Actor) =>
    context.services.data.write(
      { siteId: "s1", manifest: manifests.s1 as Manifest, actor, membership: "owner" },
      [{ op: "upsert", collection: "items", id, data: { id } }],
    );
  await write("by-person", owner);
  await write("by-agent", agent(["write"]));
  respond = async () => json({ data: { list: [{ id: "x" }] } });
  await refresh("other");
  respond = async () => json({ data: { list: [{ id: "a" }, { id: "b" }] } });
  await refresh();
  later(MINUTE);
  respond = async () => json({ data: { list: [{ id: "b" }] } });
  expect((await refresh()).message).toContain("1 deleted");
  await refresh("other");
  expect((await documents()).map((d) => d.id)).toEqual(["b", "by-agent", "by-person", "x"]);
});

test("a row someone else stored first becomes the source's own, even when it is the same", async () => {
  await site("s1", { feed: rows });
  const claimed = { op: "upsert", collection: "items", id: "a", data: { id: "a" } } as const;
  await context.services.data.write(
    { siteId: "s1", manifest: manifests.s1 as Manifest, actor: owner, membership: "owner" },
    [claimed],
  );
  respond = async () => json({ data: { list: [{ id: "a" }] } });
  await refresh();
  expect(await documents()).toMatchObject([{ id: "a", author_id: "source:feed" }]);
  later(MINUTE);
  expect((await refresh()).message).toContain("0 new or changed, 0 deleted");
  later(MINUTE);
  respond = async () => json({ data: { list: [] } });
  await refresh();
  expect(await documents()).toEqual([]);
});

test("a wrong path fails and deletes nothing", async () => {
  await site("s1", { feed: rows });
  respond = async () => json({ data: { list: [{ id: "a" }] } });
  await refresh();
  for (const [body, message] of [
    [{ data: { list: [{ uid: "a" }] } }, 'at "id"'],
    [{ data: {} }, "missing, not an array"],
    [{ data: { list: Array(LIMITS.sourceRows + 1).fill({ id: 1 }) } }, "at most 2000"],
  ] as const) {
    later(MINUTE);
    respond = async () => json(body);
    const result = await refresh();
    expect(result.state).toBe("failed");
    expect(result.message).toContain(message);
  }
  expect((await documents()).map((d) => d.id)).toEqual(["a"]);
});

test("many rows are written in batches the data service accepts", async () => {
  await site("s1", { feed: rows });
  respond = async () => json({ data: { list: Array.from({ length: 250 }, (_, id) => ({ id })) } });
  await refresh();
  expect(writes.map((batch) => batch.length)).toEqual([100, 100, 50]);
});

// Scheduling ------------------------------------------------------------------------------------

test("schedules are checked before they are accepted", () => {
  const problem = (schedule: string, timezone = "UTC") => scheduleProblem({ schedule, timezone });
  expect(scheduleProblem({ timezone: "UTC" })).toBeNull();
  expect(problem("*/5 * * * *")).toBeNull();
  expect(problem("0 9 * * 1-5", "Asia/Singapore")).toBeNull();
  expect(problem("* * * * *")).toContain("at least 5 minutes");
  expect(problem("*/7 * * * *")).toContain("4 minute");
  expect(problem("0,1 9 1 * *")).toContain("1 minute");
  expect(problem("0 0 31 2 *")).toContain("never runs");
  expect(problem("61 * * * *")).toContain("not valid cron");
  expect(problem("0 0 9 * * *")).toContain("five fields");
  expect(problem("@daily")).toContain("five fields");
  expect(problem("0 9 * * *", "Mars/Base")).toContain("Mars/Base");
});

test("a new source runs on the next tick, then on its schedule in its time zone", async () => {
  await site("s1", { feed: { ...snapshot, schedule: "0 9 * * *", timezone: "Asia/Tokyo" } });
  expect(await context.services.sources.runDue()).toBe(1);
  expect(await status()).toMatchObject({ state: "ok", nextRunAt: "2027-01-16T00:00:00.000Z" });
  expect(await context.services.sources.runDue()).toBe(0);
  // Down for three days: one run, not three.
  later(3 * 24 * 60 * MINUTE);
  expect(await context.services.sources.runDue()).toBe(1);
  expect(await context.services.sources.runDue()).toBe(0);
  expect((await status()).nextRunAt).toBe("2027-01-19T00:00:00.000Z");
  expect(await activity()).toEqual([]);
});

test("publishing keeps the next run, follows a new schedule and drops removed sources", async () => {
  const hourly = { ...snapshot, schedule: "0 * * * *" };
  await site("s1", { feed: hourly, gone: hourly });
  const { sources } = context.services;
  await sources.runDue();
  later(10 * MINUTE);
  await publish("s1", manifest({ feed: hourly }));
  expect((await status()).nextRunAt).toBe("2027-01-15T09:00:00.000Z");
  expect(await all(ports.control, sql`SELECT name FROM sources`)).toEqual([{ name: "feed" }]);

  await publish("s1", manifest({ feed: { ...snapshot, schedule: "30 * * * *" } }));
  expect((await status()).nextRunAt).toBe("2027-01-15T08:30:00.000Z");
  await publish("s1", manifest({ feed: snapshot }));
  expect((await status()).nextRunAt).toBeNull();
});

test("two servers never run the same source at once, and a crashed run is taken over", async () => {
  await site("s1", { feed: { ...snapshot, schedule: "0 * * * *" } });
  const other = createSources(context);
  let release = () => {};
  respond = () =>
    new Promise((resolve) => {
      release = () => resolve(json(1));
    });
  const running = context.services.sources.runDue();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(await other.runDue()).toBe(0);
  await expect(other.refresh(owner, "s1", "feed")).rejects.toMatchObject({
    code: "too_many",
    status: 429,
  });

  // The lease ends while the first server hangs. Its late result must not count.
  later(6 * MINUTE);
  respond = async () => json(2);
  expect(await other.runDue()).toBe(1);
  release();
  await running;
  expect(await documents()).toMatchObject([{ data: { value: 2 } }]);
  expect(await status()).toMatchObject({ state: "ok" });
});

test("one failing source stops no other, and trashed sites are left alone", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const every = { ...snapshot, schedule: "0 * * * *" };
  await site("s0", { broken: every });
  await site("s1", { bad: { ...every, url: "https://down.example.com/" }, feed: every });
  await site("s2", { feed: every }, true);
  const version = context.services.sites.unchecked.version;
  context.services.sites.unchecked.version = async (id, number) => {
    if (id === "s0") throw new Error("disk");
    return version(id, number);
  };
  respond = async (request) => {
    if (request.url.includes("down")) throw Object.assign(new Error("x"), { code: "ENOTFOUND" });
    return json(1);
  };
  expect(await context.services.sources.runDue()).toBe(2);
  expect(await status("bad")).toMatchObject({
    state: "failed",
    message: "Could not connect to down.example.com (ENOTFOUND).",
  });
  expect((await status()).state).toBe("ok");
  expect(requests).toHaveLength(2);
});

test("a source that keeps failing is tried less often, but daily, until it works", async () => {
  await site("s1", { feed: { ...snapshot, schedule: "*/30 * * * *" } });
  respond = async () => json({}, { status: 500 });
  const waits: number[] = [];
  const tick = async () => {
    expect(await context.services.sources.runDue()).toBe(1);
    const next = new Date((await status()).nextRunAt as string);
    waits.push((next.getTime() - ports.clock.getTime()) / MINUTE);
    ports.clock = next;
  };
  for (let i = 0; i < 8; i++) await tick();
  expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1440, 1440]);
  respond = async () => json({});
  await tick();
  // The first failure after a success waits no longer than usual.
  respond = async () => json({}, { status: 500 });
  await tick();
  expect(waits.slice(-2)).toEqual([30, 30]);

  // Trying by hand does not push the next scheduled run back.
  ports.clock = new Date(ports.clock.getTime() - 20 * MINUTE);
  const { nextRunAt } = await status();
  expect((await refresh()).nextRunAt).toBe(nextRunAt);
});

test("a schedule published while a source runs is the one that counts", async () => {
  await site("s1", { feed: { ...snapshot, schedule: "0 0 1 1 *" } });
  respond = async () => {
    const changed = manifest({ feed: { ...snapshot, schedule: "0 * * * *" } });
    await publish("s1", changed);
    return json(1);
  };
  await context.services.sources.runDue();
  expect((await status()).nextRunAt).toBe("2027-01-15T09:00:00.000Z");
});

// Manual refresh --------------------------------------------------------------------------------

test("a refresh needs an editor with the write scope, and waits ten seconds", async () => {
  await site("s1", { feed: snapshot });
  await expect(refresh("feed", viewer)).rejects.toMatchObject({ code: "not_found" });
  await expect(refresh("feed", agent(["read"]))).rejects.toMatchObject({ code: "forbidden" });
  await expect(refresh("constructor")).rejects.toMatchObject({ code: "not_found" });
  await expect(refresh("nope")).rejects.toMatchObject({ code: "not_found" });
  expect(requests).toHaveLength(0);
  expect((await refresh("feed", agent(["read", "write"]))).state).toBe("ok");
  later(9_000);
  await expect(refresh("feed", editor)).rejects.toMatchObject({ code: "too_many", status: 429 });
  later(1_000);
  await refresh("feed", editor);
  expect(requests).toHaveLength(2);
  expect((await activity())[0]).toEqual({
    action: "source.refreshed",
    detail: { source: "feed", state: "ok" },
  });
});

// Requests --------------------------------------------------------------------------------------

test.each([
  "https://127.0.0.1/",
  "https://0x7f.1/",
  "https://[::1]/",
  "https://localhost/",
  "https://intranet/",
  "https://printer.local/",
  "https://metadata.google.internal/",
  "https://a.localhost/",
  "https://api.example.com./",
  "https://api.example.com:8443/",
  "https://user:pass@api.example.com/",
  "https://app.test.dev/mcp",
  "https://sites.test.dev/",
  "https://other.sites.test.dev/",
])("%s is refused, directly and as a redirect", async (url) => {
  await site("s1", { direct: { ...snapshot, url }, feed: snapshot });
  expect(await refresh("direct")).toMatchObject({ state: "failed" });
  expect(requests).toHaveLength(0);
  respond = async () => new Response(null, { status: 302, headers: { location: url } });
  const result = await refresh();
  expect(result.message).toMatch(/^Cannot connect to/);
  expect(result.message).not.toContain("pass@");
  expect(requests).toHaveLength(1);
});

test("a redirect may not leave https and at most three are followed", async () => {
  await site("s1", { feed: snapshot });
  respond = async () =>
    new Response(null, { status: 301, headers: { location: "http://api.example.com/" } });
  expect((await refresh()).message).toContain("https://");
  later(MINUTE);
  requests.length = 0;
  respond = async () => new Response(null, { status: 307, headers: { location: "/again" } });
  expect((await refresh()).message).toBe("More than 3 redirects.");
  expect(requests).toHaveLength(4);
  expect(requests[0]?.redirect).toBe("manual");
  expect(requests[0]?.headers.get("user-agent")).toBe("AgentSites/1");
});

test("a response that is not JSON is described without quoting it", async () => {
  await site("s1", { feed: snapshot });
  respond = async () =>
    new Response("<p>private</p>", { headers: { "content-type": "text/html; x=private" } });
  const result = await refresh();
  expect(result).toMatchObject({
    state: "failed",
    message: "api.example.com did not return JSON (content type: text/html).",
  });
});

test("a response that is too big or too slow is cut off", async () => {
  await site("s1", { feed: snapshot });
  let sent = 0;
  let cancelled = false;
  respond = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          sent += 1024 * 1024;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }),
    );
  expect((await refresh()).message).toContain("larger than 5 MB");
  expect(sent).toBeLessThan(10 * 1024 * 1024);

  later(MINUTE);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  respond = async (request) => {
    request.signal.addEventListener("abort", () => {
      cancelled = true;
    });
    return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)) }));
  };
  const slow = refresh();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  await vi.advanceTimersByTimeAsync(LIMITS.sourceTimeoutMs);
  expect((await slow).message).toBe("No complete answer within 15 seconds.");
  expect(cancelled).toBe(true);
});

test("headers the host controls cannot be set, and a bad value is not quoted", async () => {
  await site("s1", {
    host: { ...snapshot, headers: { Host: "other.example.com" } },
    value: { ...snapshot, headers: { "X-Key": "hidden\nvalue" } },
  });
  expect((await refresh("host")).message).toContain('"Host" is set by the server');
  const { message } = await refresh("value");
  expect(message).toContain('"X-Key"');
  expect(message).not.toContain("hidden");
  expect(requests).toHaveLength(0);
});

// Secrets ---------------------------------------------------------------------------------------

const VALUE = 'k3y/with"quote$&';
const withSecret = {
  ...snapshot,
  headers: { Authorization: "Bearer {{secret:API_KEY}}", "X-A": "1" },
};
const setSecret = (input: object = {}, actor: Actor = owner) =>
  context.services.sources.setSecret(actor, "s1", {
    name: "API_KEY",
    host: "api.example.com",
    value: VALUE,
    ...input,
  });

test("a source waits for its secret, then runs on the next tick once it is entered", async () => {
  await site("s1", { feed: { ...withSecret, schedule: "0 0 1 1 *" } });
  await context.services.sources.runDue();
  const waiting = await status();
  expect(waiting.state).toBe("waiting");
  expect(waiting.message).toContain('"API_KEY"');
  expect(waiting.message).toContain("https://app.test.dev/sites/s1");
  expect(requests).toHaveLength(0);

  await setSecret({ value: ` ${VALUE}\n` });
  expect(await context.services.sources.runDue()).toBe(1);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${VALUE}`);
  expect((await status()).state).toBe("ok");
});

test("only the owner, in person, manages secrets, and nothing gives a value back", async () => {
  await site("s1", { feed: withSecret });
  const { sources } = context.services;
  await expect(setSecret({}, agent(["read", "write"]))).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(setSecret({}, editor)).rejects.toMatchObject({ code: "not_found" });
  await expect(sources.listSecrets(agent(["read"]), "s1")).rejects.toMatchObject({
    code: "forbidden",
  });
  await setSecret();
  await expect(sources.deleteSecret(editor, "s1", "API_KEY")).rejects.toThrow();
  expect(await sources.listSecrets(owner, "s1")).toEqual([
    { name: "API_KEY", host: "api.example.com", createdAt: "2027-01-15T08:00:00.000Z" },
  ]);
  await sources.deleteSecret(owner, "s1", "API_KEY");
  await expect(sources.deleteSecret(owner, "s1", "API_KEY")).rejects.toMatchObject({
    code: "not_found",
  });
  expect((await refresh()).state).toBe("waiting");
  expect((await activity()).map((entry) => entry.action)).toEqual([
    "secret.saved",
    "secret.deleted",
    "source.refreshed",
  ]);
  expect(JSON.stringify(await activity())).not.toContain(VALUE.slice(0, 8));
});

test.each([
  { name: "lower" },
  { name: "1X" },
  { host: "https://api.example.com" },
  { host: "API.example.com" },
  { host: "localhost" },
  { host: "x.sites.test.dev" },
  { value: "short" },
  { value: "two\nlines of text" },
])("a secret with %j is refused", async (input) => {
  await site("s1", {});
  await expect(setSecret(input)).rejects.toMatchObject({ code: "invalid" });
});

test("a secret bound to another host is not sent", async () => {
  await site("s1", { feed: withSecret });
  await setSecret({ host: "example.com" });
  const result = await refresh();
  expect(result.state).toBe("failed");
  expect(result.message).toContain("may only be sent to example.com");
  expect(requests).toHaveLength(0);
});

test("a redirect to another host loses the secret for good, but keeps plain headers", async () => {
  await site("s1", { feed: withSecret });
  await setSecret();
  const hops = [URL_A, "https://cdn.example.com/x", "https://api.example.com/y"];
  respond = async () =>
    requests.length < hops.length
      ? new Response(null, { status: 302, headers: { location: hops[requests.length] as string } })
      : json(1);
  expect((await refresh()).state).toBe("ok");
  expect(
    requests.map((r) => [r.url, r.headers.get("authorization"), r.headers.get("x-a")]),
  ).toEqual([
    [hops[0], `Bearer ${VALUE}`, "1"],
    [hops[1], null, "1"],
    [hops[2], null, "1"],
  ]);
});

test("a secret that comes back is neither stored nor shown", async () => {
  await site("s1", { feed: withSecret });
  await setSecret({ value: "abcdefgh1234" });
  respond = async (request) => json({ echo: { [request.headers.get("authorization") ?? ""]: 1 } });
  const body = await refresh();
  expect(body.state).toBe("failed");
  expect(body.message).toContain("contains the secret");
  expect(await documents()).toEqual([]);

  later(MINUTE);
  respond = async () =>
    new Response(null, { status: 302, headers: { location: "https://ABCDEFGH1234.local/" } });
  const redirected = await refresh();
  expect(redirected.state).toBe("failed");
  expect(redirected.message.toLowerCase()).not.toContain("abcdefgh1234");
});

// Its base64 has both + and / at every alignment, so that base64url differs.
const AWKWARD = 'sk-live-"q\\+/ ???~~~100%41b';
const inUrl = (text: string) => encodeURIComponent(text);
const toUrlSafe = (base64: string) =>
  base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unicodeEscaped = (text: string) =>
  text.replace(/[^a-z]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
const ECHOES: Record<string, (secret: string) => unknown> = {
  "as it is": (secret) => secret,
  "in upper case": (secret) => secret.toUpperCase(),
  "in a URL": inUrl,
  "in a URL with lower-case escapes": (secret) =>
    inUrl(secret).replace(/%../g, (x) => x.toLowerCase()),
  "in a form": (secret) => new URLSearchParams({ secret }).toString(),
  "in base64": (secret) => btoa(secret),
  "in base64, one byte in": (secret) => btoa(`:${secret}:x`),
  "in base64, two bytes in": (secret) => btoa(`u:${secret}:x`),
  "in base64url": (secret) => toUrlSafe(btoa(secret)),
  "in base64url, one byte in": (secret) => toUrlSafe(btoa(`:${secret}:x`)),
  "in base64url, two bytes in": (secret) => toUrlSafe(btoa(`u:${secret}:x`)),
  "in base64 in a URL": (secret) => inUrl(btoa(secret)),
  "in base64 with line breaks": (secret) => btoa(secret).replace(/.{10}/g, "$&\r\n"),
  "in JSON in a string": (secret) => JSON.stringify({ secret }),
  "in JSON in JSON in a string": (secret) => JSON.stringify(JSON.stringify({ secret })),
  "in JSON with escaped slashes": (secret) => JSON.stringify({ secret }).replaceAll("/", "\\/"),
  "in JSON with unicode escapes": (secret) => `{"secret":"${unicodeEscaped(secret)}"}`,
  "as a key": (secret) => ({ [secret]: 1 }),
};
test.each(Object.keys(ECHOES))("a secret that comes back %s is not stored", async (form) => {
  await site("s1", { feed: withSecret });
  await setSecret({ value: AWKWARD });
  respond = async () => json({ echo: ECHOES[form]?.(AWKWARD) });
  expect(await refresh()).toMatchObject({
    state: "failed",
    message: expect.stringContaining("contains the secret"),
  });
  expect(await documents()).toEqual([]);
});

test("a response that only resembles the secret is stored", async () => {
  await site("s1", { feed: withSecret });
  await setSecret({ value: AWKWARD });
  const part = AWKWARD.slice(0, -1);
  respond = async () => json([part, btoa(part), inUrl(part), "%zz \\u00", "+/\\"]);
  expect((await refresh()).state).toBe("ok");
});

test("looking for secrets takes time in proportion to the response, whatever the text", async () => {
  const names = ["A", "B", "C", "D"];
  const secret = (i: number) => `${"a".repeat(2_000)}b${"a".repeat(1_903 - i)}`;
  const headers = Object.fromEntries(names.map((name) => [name, `{{secret:${name}}}`]));
  await site("s1", { feed: { ...snapshot, headers } });
  for (const [i, name] of names.entries()) await setSecret({ name, value: secret(i) });
  // Only the last secret is in it, at the very end.
  respond = async () => json(`${"a".repeat(5_000_000)}b${"a".repeat(1_900)}`);
  expect((await refresh()).message).toContain("contains the secret");
}, 10_000);

test("secrets are encrypted for one site, name, host and master key", async () => {
  await site("s1", { feed: withSecret, copy: { ...snapshot, headers: { A: "{{secret:COPY}}" } } });
  await setSecret();
  const stored = () =>
    all<{ ciphertext: string }>(ports.control, sql`SELECT ciphertext FROM secrets`);
  const [first] = await stored();
  expect(first?.ciphertext).toMatch(/^v1\./);
  expect(first?.ciphertext).not.toContain(btoa(VALUE).slice(0, 12));
  await setSecret();
  expect((await stored())[0]).not.toEqual(first);

  // Someone with database access moves the row to another name.
  await ports.control.batch([
    sql`INSERT INTO secrets (site_id, name, host, ciphertext, created_at)
        SELECT site_id, 'COPY', host, ciphertext, created_at FROM secrets`,
  ]);
  expect((await refresh("copy")).message).toContain("can no longer be read");

  const other = createSources({
    ...context,
    config: { ...context.config, masterKey: btoa("another master key of 32 bytes!!") },
  });
  expect((await other.refresh(owner, "s1", "feed")).message).toContain("can no longer be read");
  expect(requests).toHaveLength(0);
});

test("only editors see how the sources are doing", async () => {
  await site("s1", { feed: { url: URL_A, into: "items" } });
  const { sources } = context.services;
  expect(await sources.status(editor, "s1")).toHaveLength(1);
  await expect(sources.status(viewer, "s1")).rejects.toMatchObject({ code: "not_found" });
});
