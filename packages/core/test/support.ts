/** In-memory ports for tests. The real drivers live in targets/. */
import { DatabaseSync } from "node:sqlite";
import { GuardFailed } from "../src/db/sql.ts";
import type { SqlResult } from "../src/ports.ts";
import {
  type Blobs,
  type Config,
  migrate,
  type Outbound,
  type Ports,
  type Sql,
} from "./promises.ts";

/** Part of a service, checked against the real type, that says so when a test needs another part. */
export const fake = <T extends object>(parts: Partial<T>): T =>
  new Proxy(parts as T, {
    get(target, name) {
      if (name in target || typeof name === "symbol") return target[name as keyof T];
      throw new Error(`This test's stand-in has no "${name}".`);
    },
  });

/** The body of a reply, in the shape the test is about to check. */
export const jsonOf = async <T>(response: Response | Promise<Response>): Promise<T> =>
  (await (await response).json()) as T;

export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    dialect: "sqlite",
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results: SqlResult[] = statements.map(({ sql, params = [] }) => {
          // D1 refuses more, and nothing else here would notice before that.
          if (params.length > 100) throw new Error(`${params.length} parameters in: ${sql}`);
          const prepared = db.prepare(sql);
          const rows = prepared.all(...params) as SqlResult["rows"];
          const { n } = db.prepare("SELECT changes() AS n").get() as { n: number };
          return { rows, changes: n };
        });
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        if (/CHECK constraint failed: ok = 1/.test((error as Error).message))
          throw new GuardFailed();
        throw error;
      }
    },
  };
}

export function memoryBlobs(): Blobs {
  const store = new Map<string, Uint8Array>();
  return {
    async put(key, bytes) {
      store.set(key, bytes.slice());
    },
    async get(key) {
      return store.get(key)?.slice() ?? null;
    },
    async delete(keys) {
      for (const key of keys) store.delete(key);
    },
  };
}

/** Every row of these databases, to see what a call changed. */
export async function rowsOf(...databases: Sql[]): Promise<Record<string, unknown[]>> {
  const all: Record<string, unknown[]> = {};
  for (const database of databases) {
    const read = async (sql: string) => (await database.batch([{ sql }]))[0]?.rows ?? [];
    for (const { name } of await read("SELECT name FROM sqlite_master WHERE type = 'table'"))
      all[`${name}`] = await read(`SELECT * FROM ${name}`);
  }
  return all;
}

export interface TestPorts extends Ports {
  /** Set to move the clock. */
  clock: Date;
}

export async function testPorts(
  outbound: Outbound = async () => new Response("no network", { status: 500 }),
): Promise<TestPorts> {
  const control = memorySql();
  const siteData = memorySql();
  await migrate(control, "control");
  await migrate(siteData, "site_data");
  const ports: TestPorts = {
    control,
    siteData: () => siteData,
    blobs: memoryBlobs(),
    outbound,
    clock: new Date("2027-01-15T08:00:00.000Z"),
    now: () => ports.clock,
    defer(work) {
      void work;
    },
  };
  return ports;
}

export const testConfig: Config = {
  appOrigin: "http://localhost:8787",
  sitesHost: "localhost:8787",
  masterKey: "dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLWxvbmctISE=",
};
