/**
 * What version 1 stored must work on this server. `fixtures/version-1.json` is a database, its file
 * storage and an export, all written by version 1. Never edit it to make a test pass: servers out
 * there hold the same. When a later version stores something new, add a file beside it.
 */
import { gzipSync } from "node:zlib";
import { packTar } from "modern-tar";
import { beforeEach, expect, test } from "vitest";
import type { DataContext, Query } from "../src/contracts.ts";
import { MIGRATIONS, migrate, type Schema } from "../src/db/schema.ts";
import { sql } from "../src/db/sql.ts";
import type { Sql, SqlValue } from "../src/ports.ts";
import stored from "./fixtures/version-1.json" with { type: "json" };
import { ann, bob, setup } from "./sites-support.ts";
import { memorySql, testPorts } from "./support.ts";

const { siteId } = stored;
let world: Awaited<ReturnType<typeof setup>>;

/** A database as version 1 left it, brought up to date the way a server does when it starts. */
async function upgraded(schemas: Schema[], tables: Record<string, Record<string, SqlValue>[]>) {
  const db: Sql = memorySql();
  for (const schema of schemas) await migrate(db, schema, MIGRATIONS[schema].slice(0, 1));
  for (const [table, rows] of Object.entries(tables))
    if (table !== "migrations")
      await db.batch(
        rows.map((row) => ({
          sql: `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
            .map(() => "?")
            .join(", ")})`,
          params: Object.values(row),
        })),
      );
  for (const schema of schemas) await migrate(db, schema);
  return db;
}

beforeEach(async () => {
  const ports = await testPorts();
  ports.control = await upgraded(["control", "auth"], stored.control);
  const siteData = await upgraded(["site_data"], stored.siteData);
  ports.siteData = () => siteData;
  for (const [key, text] of Object.entries(stored.blobs))
    await ports.blobs.put(key, new TextEncoder().encode(text));
  world = await setup(ports);
});

async function asOwner(id = siteId): Promise<DataContext> {
  const site = await world.sites.get(ann, id);
  const { manifest } = await world.sites.readVersion(site);
  return { siteId: site.id, manifest, actor: ann, membership: site.membership };
}

test("the site opens for the same people, with its history and its trash", async () => {
  const { sites } = world;
  expect(await sites.get(ann, "beijing-trip")).toMatchObject({
    role: "owner",
    draftVersion: 2,
    liveVersion: 1,
  });
  expect((await sites.get(bob, siteId)).role).toBe("editor");
  expect((await sites.history(ann, siteId)).map(({ message }) => message)).toEqual([
    "Second",
    "First version",
  ]);
  expect((await sites.activity(ann, siteId)).length).toBeGreaterThan(5);
  expect((await sites.listTrash(ann)).map(({ name }) => name)).toEqual(["Old"]);
});

test("its documents are found, sorted and changed through the index that version 1 wrote", async () => {
  const { data } = world.context.services;
  const ctx = await asOwner();
  const ids = async (query: Query) =>
    (await data.query(ctx, "stops", query)).documents.map(({ id }) => id);
  const long = `Long ${"é".repeat(250)} end`;
  expect(await ids({ where: { title: "Great Wall" } })).toEqual(["wall"]);
  expect(await ids({ where: { title: "烤鸭 dinner" } })).toEqual(["duck"]);
  expect(await ids({ where: { title: long } })).toEqual(["long"]);
  expect(await ids({ where: { cost: -12.5 } })).toEqual(["wall"]);
  expect(await ids({ where: { booked: false } })).toEqual(["duck"]);
  expect(await ids({ orderBy: "day" })).toEqual(["duck", "tea", "wall", "long"]);
  expect(await ids({ orderBy: "cost" })).toEqual(["long", "tea", "wall", "duck"]);

  await data.write(ctx, [{ op: "update", collection: "stops", id: "tea", data: { day: 9 } }]);
  expect(await ids({ where: { day: 9 } })).toEqual(["tea"]);
  expect(await ids({ where: { day: 2 } })).toEqual(["duck"]);
});

test("it can be edited, published, refreshed and moved", async () => {
  const { context, ports, sites, transfer } = world;
  await sites.commit(ann, siteId, {
    baseVersion: 2,
    message: "",
    changes: [{ path: "index.html", edits: [{ oldText: "Beijing", newText: "Xi'an" }] }],
  });
  const published = await sites.publish(ann, siteId, 3);
  expect(published).toMatchObject({ site: { liveVersion: 3 }, hostsAwaitingApproval: [] });

  ports.outbound = async () => Response.json([{ code: "SGD", rate: 6 }]);
  world.later(1);
  const refreshed = await context.services.sources.refresh(ann, siteId, "rates");
  expect(refreshed.state).toBe("ok");
  const { documents } = await context.services.data.query(await asOwner(), "rates", {});
  expect(documents.map(({ data }) => data)).toEqual([{ code: "SGD", rate: 6 }]);

  const link = await transfer.createDownload(ann, siteId, { includeData: true });
  const archive = await transfer.sendDownload(link.url.split("/").at(-1) as string);
  const copy = await transfer.importSite(ann, new Uint8Array(await archive.arrayBuffer()), {});
  expect((await context.services.data.stats(await asOwner(copy.id))).length).toBe(2);
});

test("an export that version 1 made can be imported", async () => {
  const { context, transfer } = world;
  const entries = Object.entries(stored.archive).map(([name, body]) => ({
    header: { name, size: new TextEncoder().encode(body).length, type: "file" as const },
    body,
  }));
  const copy = await transfer.importSite(ann, new Uint8Array(gzipSync(await packTar(entries))), {});
  const ctx = await asOwner(copy.id);
  expect(await context.services.data.stats(ctx)).toEqual([
    { collection: "stops", documents: 4, undeclared: false },
    { collection: "rates", documents: 2, undeclared: false },
  ]);
  const tea = await context.services.data.get(ctx, "stops", "tea");
  expect(tea).toMatchObject({ data: { title: "Tea house", day: 2 }, outside: true });
});

test("a version stored before site.json had today's fields still works", async () => {
  // As if none of the fields that have a default had existed.
  const old = JSON.stringify({
    format: 1,
    name: "Trip",
    collections: { stops: { access: { read: "anyone" } }, notes: {} },
    sources: { weather: { url: "https://api.example.com/weather", into: "notes" } },
  });
  await world.ports.control.batch([
    sql`UPDATE versions SET manifest = ${old} WHERE site_id = ${siteId}`,
  ]);
  const ctx = await asOwner();
  expect(ctx.manifest).toMatchObject({
    description: "",
    hosts: [],
    collections: {
      stops: { access: { read: "anyone", create: "editor" } },
      notes: { access: { read: "editor" } },
    },
    sources: { weather: { mode: "snapshot", timezone: "UTC", headers: {}, prune: true } },
  });
  const published = await world.sites.publish(ann, siteId, 2);
  expect(published).toMatchObject({ site: { liveVersion: 2 }, hostsAwaitingApproval: [] });
});
