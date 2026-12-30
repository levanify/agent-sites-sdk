import { LIMITS, type Manifest } from "@agent-sites/format";
import { expect, test, vi } from "vitest";
import type { Actor } from "../src/contracts.ts";
import { all, sql } from "../src/db/sql.ts";
import { createSources } from "../src/sources/index.ts";
import { scheduleProblem } from "../src/sources/schedule.ts";
import {
  activity,
  agent,
  context,
  documents,
  editor,
  json,
  later,
  MINUTE,
  manifest,
  manifests,
  network,
  owner,
  ports,
  publish,
  refresh,
  requests,
  rows,
  site,
  snapshot,
  status,
  URL_A,
  viewer,
  writes,
} from "./sources-support.ts";

// Mapping and storing -------------------------------------------------------------------------

test("a snapshot is stored as one document, and the same data again is not a write", async () => {
  await site("s1", { feed: snapshot });
  network.respond = async () => json([1, { a: 1, b: 2 }]);
  expect(await refresh()).toMatchObject({ state: "ok", message: "Fetched and stored." });
  later(MINUTE);
  network.respond = async () => json([1, { b: 2, a: 1 }]);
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
  network.respond = async () => json("x".repeat(LIMITS.documentBytes));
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
  network.respond = async () => json({ data: { list } });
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
  network.respond = async () => json({ data: { list: [{ id: "x" }] } });
  await refresh("other");
  network.respond = async () => json({ data: { list: [{ id: "a" }, { id: "b" }] } });
  await refresh();
  later(MINUTE);
  network.respond = async () => json({ data: { list: [{ id: "b" }] } });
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
  network.respond = async () => json({ data: { list: [{ id: "a" }] } });
  await refresh();
  expect(await documents()).toMatchObject([{ id: "a", author_id: "source:feed" }]);
  later(MINUTE);
  expect((await refresh()).message).toContain("0 new or changed, 0 deleted");
  later(MINUTE);
  network.respond = async () => json({ data: { list: [] } });
  await refresh();
  expect(await documents()).toEqual([]);
});

test("a wrong path fails and deletes nothing", async () => {
  await site("s1", { feed: rows });
  network.respond = async () => json({ data: { list: [{ id: "a" }] } });
  await refresh();
  for (const [body, message] of [
    [{ data: { list: [{ uid: "a" }] } }, 'at "id"'],
    [{ data: {} }, "missing, not an array"],
    [{ data: { list: Array(LIMITS.sourceRows + 1).fill({ id: 1 }) } }, "at most 2000"],
  ] as const) {
    later(MINUTE);
    network.respond = async () => json(body);
    const result = await refresh();
    expect(result.state).toBe("failed");
    expect(result.message).toContain(message);
  }
  expect((await documents()).map((d) => d.id)).toEqual(["a"]);
});

test("many rows are written in batches the data service accepts", async () => {
  await site("s1", { feed: rows });
  network.respond = async () =>
    json({ data: { list: Array.from({ length: 250 }, (_, id) => ({ id })) } });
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
  network.respond = () =>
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
  network.respond = async () => json(2);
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
  network.respond = async (request) => {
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
  network.respond = async () => json({}, { status: 500 });
  const waits: number[] = [];
  const tick = async () => {
    expect(await context.services.sources.runDue()).toBe(1);
    const next = new Date((await status()).nextRunAt as string);
    waits.push((next.getTime() - ports.clock.getTime()) / MINUTE);
    ports.clock = next;
  };
  for (let i = 0; i < 8; i++) await tick();
  expect(waits).toEqual([30, 60, 120, 240, 480, 960, 1440, 1440]);
  network.respond = async () => json({});
  await tick();
  // The first failure after a success waits no longer than usual.
  network.respond = async () => json({}, { status: 500 });
  await tick();
  expect(waits.slice(-2)).toEqual([30, 30]);

  // Trying by hand does not push the next scheduled run back.
  ports.clock = new Date(ports.clock.getTime() - 20 * MINUTE);
  const { nextRunAt } = await status();
  expect((await refresh()).nextRunAt).toBe(nextRunAt);
});

test("a schedule published while a source runs is the one that counts", async () => {
  await site("s1", { feed: { ...snapshot, schedule: "0 0 1 1 *" } });
  network.respond = async () => {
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
  network.respond = async () => new Response(null, { status: 302, headers: { location: url } });
  const result = await refresh();
  expect(result.message).toMatch(/^Cannot fetch from/);
  expect(result.message).not.toContain("pass@");
  expect(requests).toHaveLength(1);
});

test("a redirect may not leave https and at most three are followed", async () => {
  await site("s1", { feed: snapshot });
  network.respond = async () =>
    new Response(null, { status: 301, headers: { location: "http://api.example.com/" } });
  expect((await refresh()).message).toContain("https://");
  later(MINUTE);
  requests.length = 0;
  network.respond = async () =>
    new Response(null, { status: 307, headers: { location: "/again" } });
  expect((await refresh()).message).toBe("More than 3 redirects.");
  expect(requests).toHaveLength(4);
  expect(requests[0]?.redirect).toBe("manual");
  expect(requests[0]?.headers.get("user-agent")).toBe("AgentSites/1");
});

test("a response that is not JSON is described without quoting it", async () => {
  await site("s1", { feed: snapshot });
  network.respond = async () =>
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
  network.respond = async () =>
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
  network.respond = async (request) => {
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

test("only editors see how the sources are doing", async () => {
  await site("s1", { feed: { url: URL_A, into: "items" } });
  const { sources } = context.services;
  expect(await sources.status(editor, "s1")).toHaveLength(1);
  await expect(sources.status(viewer, "s1")).rejects.toMatchObject({ code: "not_found" });
});
