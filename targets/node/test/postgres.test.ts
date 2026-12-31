import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conformance, open, sqlOf } from "@agent-sites/core/testing";
import { Effect, Redacted } from "effect";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { fileBlobs } from "../src/blobs/files.ts";
import { openPostgres } from "../src/postgres.ts";
import { toPostgres } from "../src/postgres-query.ts";
import { migrateAll } from "../src/server.ts";
import { openSqlite } from "../src/sqlite.ts";
import { hostedDatabase } from "./pooler.ts";
import { needs, portsFrom } from "./support.ts";

/** One server's connections to the database at this address. */
const connect = async (address: string, max?: number) => {
  const { value, close } = await open(openPostgres(Redacted.make(address), max));
  return { ...sqlOf(value), driver: value, close };
};
const url = needs("TEST_DATABASE_URL", "Postgres");

if (url)
  conformance("Postgres and a folder", async () => {
    const folder = await mkdtemp(join(tmpdir(), "agent-sites-blobs-"));
    const [full, empty] = [await hostedDatabase(url), await hostedDatabase(url)];
    const db = await connect(full.url);
    const servers = [await connect(empty.url), await connect(empty.url)] as const;
    await Effect.runPromise(migrateAll(db.driver));
    return {
      ports: portsFrom(db.driver, fileBlobs(folder)),
      emptyDatabase: async () => [...servers],
      async close() {
        for (const open of [db, ...servers]) await open.close();
        for (const database of [full, empty]) await database.close();
        await rm(folder, { recursive: true });
      },
    };
  });

test.runIf(url)("many servers may start at once on a new database", async () => {
  const database = await hostedDatabase(url as string);
  const servers = await Promise.all(Array.from({ length: 8 }, () => connect(database.url)));
  await Promise.all(servers.map(({ driver }) => Effect.runPromise(migrateAll(driver))));
  const [steps, rights] = await (servers[0] as (typeof servers)[number]).batch([
    { sql: "SELECT name, step FROM migrations ORDER BY name, step" },
    {
      sql: "SELECT rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user",
    },
  ]);
  const sqlite = await open(openSqlite(":memory:"));
  await Effect.runPromise(migrateAll(sqlite.value));
  const [alone] = await sqlOf(sqlite.value).batch([
    { sql: "SELECT name, step FROM migrations ORDER BY name, step" },
  ]);
  expect(steps?.rows).toEqual(alone?.rows);
  expect(rights?.rows).toEqual([{ rolsuper: 0, rolbypassrls: 0, rolcreaterole: 0 }]);
  await sqlite.close();
  for (const server of servers) await server.close();
  await database.close();
});

test.runIf(url)("opens five connections at most, or as many as it is told", async () => {
  for (const max of [undefined, 2]) {
    const db = await connect(url as string, max);
    const answers = await Promise.all(
      Array.from({ length: 12 }, () =>
        db.batch([{ sql: "SELECT pg_backend_pid() AS pid, pg_sleep(0.05)" }]),
      ),
    );
    expect(new Set(answers.map(([answer]) => answer?.rows[0]?.pid)).size).toBe(max ?? 5);
    await db.close();
  }
});

test.runIf(url)("the pooler of these tests stops what needs a session", async () => {
  const database = await hostedDatabase(url as string);
  const ask = async (query: string | pg.QueryConfig, options: pg.ClientConfig = {}) => {
    const client = new pg.Client({ connectionString: database.url, ...options });
    client.on("error", () => {});
    try {
      await client.connect();
      return (await client.query(query)).rows;
    } finally {
      await client.end().catch(() => {});
    }
  };
  expect(await ask({ text: "SELECT $1::text AS a", values: ["yes"] })).toEqual([{ a: "yes" }]);
  for (const query of [
    "LISTEN news",
    "SET lock_timeout = '1s'",
    "SELECT pg_advisory_lock(1)",
    { name: "kept", text: "SELECT 1" },
  ])
    await expect(ask(query), JSON.stringify(query)).rejects.toThrow(/pooler refuses/);
  await expect(ask("SELECT 1", { statement_timeout: 1000 })).rejects.toThrow(/startup parameter/);
  await database.close();
});

test.runIf(url)("a connection lost in the middle of a query fails that query only", async () => {
  const db = await connect(url as string);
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
