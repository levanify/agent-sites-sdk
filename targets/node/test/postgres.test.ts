import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Changes } from "@agent-sites/core";
import { conformance } from "@agent-sites/core/testing";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { fileBlobs } from "../src/blobs/files.ts";
import { openPostgres, toPostgres } from "../src/postgres.ts";
import { migrateAll } from "../src/server.ts";
import { needs, portsFrom } from "./support.ts";

const url = needs("TEST_DATABASE_URL", "Postgres");

if (url)
  conformance("Postgres and a folder", async () => {
    const folder = await mkdtemp(join(tmpdir(), "agent-sites-blobs-"));
    const admin = new pg.Client(url);
    await admin.connect();
    const names: string[] = [];
    async function newDatabase() {
      const name = `conformance_${randomUUID().replaceAll("-", "")}`;
      await admin.query(`CREATE DATABASE ${name}`);
      names.push(name);
      return Object.assign(new URL(url as string), { pathname: `/${name}` }).href;
    }
    const db = openPostgres(await newDatabase());
    const empty = await newDatabase();
    const servers = [openPostgres(empty), openPostgres(empty)] as const;
    await migrateAll(db);
    return {
      ports: portsFrom(db, fileBlobs(folder)),
      emptyDatabase: async () => [...servers],
      async close() {
        for (const open of [db, ...servers]) await open.close();
        for (const name of names) await admin.query(`DROP DATABASE ${name}`);
        await admin.end();
        await rm(folder, { recursive: true });
      },
    };
  });

test.runIf(url)("a change made by one server reaches those who wait on another", async () => {
  const [here, there] = [openPostgres(url as string), openPostgres(url as string)];
  await migrateAll(here);
  const [ours, theirs] = [new Changes(here), new Changes(there)];
  const siteId = randomUUID();
  const change = () =>
    theirs.announcing(there, siteId).batch([
      {
        sql: `INSERT INTO collections (site_id, collection, revision) VALUES (?, 'stops', 1)
          ON CONFLICT (site_id, collection) DO UPDATE SET revision = collections.revision + 1`,
        params: [siteId],
      },
    ]);
  await change();
  // The first look may tell without a change.
  await ours.next(siteId, 5_000);
  expect(await ours.next(siteId, 2_500)).toBe(false);
  const waiting = ours.next(siteId, 10_000);
  const started = Date.now();
  await change();
  expect(await waiting).toBe(true);
  expect(Date.now() - started).toBeLessThan(3_000);
  await here.close();
  await there.close();
});

test.runIf(url)("a connection lost in the middle of a query fails that query only", async () => {
  const db = openPostgres(url as string);
  const admin = new pg.Client(url);
  await admin.connect();
  const slow = expect(db.batch([{ sql: "SELECT pg_sleep(20)" }])).rejects.toThrow();
  await vi.waitFor(async () => {
    const killed = await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE query LIKE 'SELECT pg_sleep%' AND state = 'active'`,
    );
    expect(killed.rowCount).toBe(1);
  });
  await slow;
  // An 'error' event nobody listens to would end the process here, and the run with it.
  const [result] = await db.batch([{ sql: "SELECT 1 AS up" }]);
  expect(result?.rows).toEqual([{ up: 1 }]);
  await admin.end();
  await db.close();
});

test("question marks inside quotes are not parameters", () => {
  expect(
    toPostgres({
      sql: `SELECT '?', 'it''s ?', "odd?" FROM t WHERE a = ? AND b = ? AND c = ? AND d > ?`,
      params: ["x", null, 3, 1.5],
    }),
  ).toEqual({
    text: `SELECT '?', 'it''s ?', "odd?" FROM t WHERE a = $1::text AND b = NULL AND c = $2::bigint AND d > $3::double precision`,
    values: ["x", 3, 1.5],
  });
  expect(() => toPostgres({ sql: "SELECT ?", params: [] })).toThrow(/More \?/);
  expect(() => toPostgres({ sql: "SELECT 1", params: [1] })).toThrow(/More parameters/);
});
