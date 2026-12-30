import { Manifest } from "@agent-sites/format";
import { describe, expect, test, vi } from "vitest";
import { all, sql } from "../src/db/sql.ts";
import { purgeTrash } from "../src/sites/index.ts";
import { ann, bob, eve, setup } from "./sites-support.ts";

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
    expect((await sites.listTrash(ann)).map((site) => site.id)).toEqual([id]);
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
