import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conformance } from "@agent-sites/core/testing";
import pg from "pg";
import { expect, test } from "vitest";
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
