import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Changes } from "../src/data/changes.ts";
import { migrate } from "../src/db/schema.ts";
import type { Sql } from "../src/ports.ts";
import { memorySql } from "./support.ts";

let db: Sql;
let looks: number;
beforeEach(async () => {
  vi.useFakeTimers();
  const inner = memorySql();
  await migrate(inner, "site_data");
  looks = 0;
  db = {
    dialect: inner.dialect,
    batch(statements) {
      if (statements[0]?.sql.includes("SUM(revision)")) looks++;
      return inner.batch(statements);
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
});

const change = (changes: Changes, siteId: string) =>
  changes.announcing(db, siteId).batch([
    {
      sql: `INSERT INTO collections (site_id, collection, revision) VALUES (?, 'stops', 1)
        ON CONFLICT (site_id, collection) DO UPDATE SET revision = collections.revision + 1`,
      params: [siteId],
    },
  ]);

it("tells everybody who waits for that site, and nobody else", async () => {
  const changes = new Changes();
  const waiting = [changes.next("a", 5_000), changes.next("a", 5_000), changes.next("b", 5_000)];
  await change(changes, "a");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await Promise.all(waiting)).toEqual([true, true, false]);
});

it("finds what another server changed with one query a second, and none when nobody waits", async () => {
  const [ours, theirs] = [new Changes(db), new Changes(db)];
  await change(theirs, "a");
  // The first look may tell without a change.
  await ours.next("a", 5_000);
  const waiting = Array.from({ length: 50 }, () => ours.next("a", 20_000));
  await vi.advanceTimersByTimeAsync(3_000);
  await change(theirs, "a");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(new Set(await Promise.all(waiting))).toEqual(new Set([true]));
  expect(looks).toBeLessThanOrEqual(6);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(looks).toBeLessThanOrEqual(7);
});

it("answers everybody when the server stops", async () => {
  const changes = new Changes();
  const waiting = changes.next("a", 60_000);
  changes.close();
  expect(await waiting).toBe(false);
  expect(await changes.next("a", 60_000)).toBe(false);
});
