import { beforeEach, expect, it } from "vitest";
import type { DataContext, UserActor, Write } from "../src/contracts.ts";
import { purgeSiteData } from "../src/data/index.ts";
import { purgeTrash } from "../src/sites/index.ts";
import { agentOf, ann, bob, eve, manifest, setup } from "./sites-support.ts";

const DAY = 24 * 60;
let server: Awaited<ReturnType<typeof setup>>;
let siteId: string;
/** Keys of the stored copies, as opposed to the site's own files. */
let copies: Set<string>;

beforeEach(async () => {
  server = await setup();
  copies = new Set();
  const { put, delete: remove } = server.ports.blobs;
  server.ports.blobs.put = async (key, bytes) => {
    if (key.includes("/snapshot_")) copies.add(key);
    await put.call(server.ports.blobs, key, bytes);
  };
  server.ports.blobs.delete = async (keys) => {
    for (const key of keys) copies.delete(key);
    await remove.call(server.ports.blobs, keys);
  };
  const { sites } = server.context.services;
  ({ id: siteId } = await sites.create(ann, { name: "Trip" }));
  const collections = { stops: { access: { read: "signed-in", create: "signed-in" } }, notes: {} };
  await sites.commit(ann, siteId, {
    ...{ baseVersion: 0, message: "" },
    changes: [{ path: "site.json", content: manifest({ collections }) }],
  });
});

const as = async (actor: UserActor): Promise<DataContext> => ({
  ...{ siteId, actor, membership: actor === ann ? "owner" : null },
  manifest: (await server.context.services.sites.unchecked.version(siteId, 1)).manifest,
});
const write = async (actor: UserActor, ...writes: Write[]) =>
  server.context.services.data.write(await as(actor), writes);
const documents = async () => {
  const found = [];
  for (const collection of ["notes", "stops"]) {
    const page = await server.context.services.data.query(await as(ann), collection, {});
    for (const { rev: _, ...document } of page.documents) found.push({ collection, ...document });
  }
  return found;
};
const nextDay = async () => {
  server.later(DAY);
  await server.context.services.snapshots.takeDue();
  return server.context.services.snapshots.list(ann, siteId);
};

it("copies a site's data once a day, if it has changed, and brings it back whole", async () => {
  const { snapshots, sites } = server.context.services;
  expect(await nextDay()).toEqual([]);
  await write(ann, { op: "create", collection: "stops", id: "a", data: { title: "Beijing" } });
  await write(bob, { op: "create", collection: "stops", id: "b", data: { title: "Xi'an" } });
  await snapshots.takeDue();
  expect(await snapshots.list(ann, siteId)).toEqual([]);
  const before = await documents();
  const [first] = await nextDay();
  expect(first).toMatchObject({ documents: 2 });
  expect(await nextDay()).toHaveLength(1);

  await write(
    ann,
    { op: "delete", collection: "stops", id: "a" },
    { op: "update", collection: "stops", id: "b", data: { title: "Oops" } },
    { op: "create", collection: "notes", id: "n", data: {} },
  );
  const after = await documents();
  await snapshots.restore(ann, siteId, first?.id as string);
  expect(await documents()).toEqual(before);
  const [undo] = await snapshots.list(ann, siteId);
  expect(undo).toMatchObject({ documents: 2 });
  await snapshots.restore(ann, siteId, undo?.id as string);
  expect(await documents()).toEqual(after);
  // Ann changed it last, but it stays Bob's.
  const theirs = await server.context.services.data.query(await as(bob), "stops", {});
  expect(theirs.documents).toMatchObject([{ id: "b", mine: true, data: { title: "Oops" } }]);
  expect((await sites.activity(ann, siteId))[0]).toMatchObject({
    action: "data.restored",
  });
});

it("lets only a person who owns the site bring data back", async () => {
  const { snapshots } = server.context.services;
  await write(ann, { op: "create", collection: "stops", data: {} });
  const id = (await nextDay())[0]?.id as string;
  await expect(snapshots.list(eve, siteId)).rejects.toMatchObject({ code: "not_found" });
  await expect(snapshots.restore(eve, siteId, id)).rejects.toMatchObject({ code: "not_found" });
  await expect(snapshots.restore(agentOf(ann), siteId, id)).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(snapshots.restore(ann, siteId, "snapshot_x")).rejects.toMatchObject({
    code: "not_found",
  });
});

it("fills a lost document database again, but not one that somebody emptied", async () => {
  await write(ann, { op: "create", collection: "stops", id: "a", data: { title: "Beijing" } });
  const before = await documents();
  await nextDay();
  await purgeSiteData(server.ports.siteData(siteId), siteId);
  expect(await documents()).toEqual([]);
  await nextDay();
  expect(await documents()).toEqual(before);

  await write(ann, { op: "delete", collection: "stops", id: "a" });
  await nextDay();
  await nextDay();
  expect(await documents()).toEqual([]);
});

it("keeps two weeks and how it was before, and nothing once the site is deleted for good", async () => {
  for (let day = 0; day < 20; day++) {
    await write(ann, { op: "create", collection: "stops", data: { day } });
    await nextDay();
  }
  const kept = await server.context.services.snapshots.list(ann, siteId);
  expect(kept.map((snapshot) => snapshot.documents)).toEqual(
    Array.from({ length: kept.length }, (_, index) => 20 - index),
  );
  expect(kept).toHaveLength(16);
  expect(copies.size).toBe(16);
  await server.context.services.sites.trash(ann, siteId);
  server.later(31 * DAY);
  await purgeTrash(server.context);
  expect(copies.size).toBe(0);
});
