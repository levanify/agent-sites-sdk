import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Blobs, Sql as Driver } from "@agent-sites/core";
import { blobsOf, type Harness, open, type Ports, sqlOf } from "@agent-sites/core/testing";
import { AwsClient } from "aws4fetch";
import { Effect } from "effect";
import { test } from "vitest";
import { migrateAll } from "../src/server.ts";
import { openSqlite } from "../src/sqlite.ts";

/** The Node ports, without a network. */
export const portsFrom = (db: Driver, blobs: Blobs["Service"]): Ports => ({
  control: sqlOf(db),
  siteData: () => sqlOf(db),
  blobs: blobsOf(blobs),
  outbound: async () => new Response("no network in tests", { status: 502 }),
  now: () => new Date(),
  defer: (work) => void work,
});

export async function sqliteHarness(blobs: Blobs["Service"]): Promise<Harness> {
  const folder = await mkdtemp(join(tmpdir(), "agent-sites-"));
  const file = (name: string) => open(openSqlite(join(folder, name)));
  const [db, first, second] = [await file("data.db"), await file("new.db"), await file("new.db")];
  await Effect.runPromise(migrateAll(db.value));
  return {
    ports: portsFrom(db.value, blobs),
    emptyDatabase: async () => [sqlOf(first.value), sqlOf(second.value)],
    async close() {
      for (const each of [db, first, second]) await each.close();
      await rm(folder, { recursive: true });
    },
  };
}

/** The value of `name`, or a skipped test and a line that says how to run it. */
export function needs(name: string, what: string): string | undefined {
  const value = process.env[name];
  if (value) return value;
  const message = `${what} not tested: ${name} is not set. Run: pnpm --filter @agent-sites/node test:containers`;
  // Not console.warn, which some reporters hide.
  process.stderr.write(`${message}\n`);
  test.skip(message, () => {});
  return undefined;
}

/** The account of the container that `containers.ts` starts. */
export const s3Keys = { accessKeyId: "agent-sites", secretAccessKey: "agent-sites-test" };

export async function createBucket(endpoint: string, name: string): Promise<void> {
  const client = new AwsClient({ ...s3Keys, region: "us-east-1", service: "s3" });
  const created = await client.fetch(`${endpoint}/${name}`, { method: "PUT" });
  if (!created.ok && created.status !== 409) throw new Error(await created.text());
}
