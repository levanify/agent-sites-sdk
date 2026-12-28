import { expect, test } from "vitest";
import { MIGRATIONS, migrate, type Schema } from "../src/db/schema.ts";
import { all, sql } from "../src/db/sql.ts";
import { hashBytes } from "../src/ids.ts";
import { memorySql } from "./support.ts";

/** Steps that servers out there have applied, by the first characters of their SHA-256. */
const SHIPPED: Record<Schema, string[]> = {
  control: [
    "067cabaa2075d2bb",
    "e130de1cb3aaf9d0",
    "4d0d87e6519ec936",
    "bb5918e0baa0023d",
    "00b12a23c42ea335",
    "5333527107e3acf1",
  ],
  site_data: ["504bccd9fcc9cdbc"],
  auth: ["1fa2fa5f5a83a056", "ce91168b3e471d2b"],
};

test.each(Object.keys(MIGRATIONS) as Schema[])(
  "no step of %s that has shipped is ever changed",
  async (schema) => {
    const hashes = await Promise.all(
      MIGRATIONS[schema].map(async (step) =>
        (await hashBytes(new TextEncoder().encode(step.join(";\n")))).slice(0, 16),
      ),
    );
    expect(
      hashes,
      `A step of "${schema}" differs from what servers have applied, so they would never get the change. Undo the edit and append a new step instead. If you did append one, add its hash to SHIPPED.`,
    ).toEqual(SHIPPED[schema]);
  },
);

test("an upgrade keeps every row, and several servers may do it at once", async () => {
  const db = memorySql();
  const at = "2027-01-15T08:00:00.000Z";
  await migrate(db, "control", MIGRATIONS.control.slice(0, 1));
  await db.batch([
    sql`INSERT INTO sites (id, slug, name, owner_id, visibility, draft_version, created_at, updated_at)
      VALUES ('s1', 'trip', 'Trip', 'u1', 'private', 0, ${at}, ${at})`,
  ]);
  await Promise.all([migrate(db, "control"), migrate(db, "control")]);
  await migrate(db, "control");
  expect(await all(db, sql`SELECT slug FROM sites`)).toEqual([{ slug: "trip" }]);
  const steps = await all(db, sql`SELECT step FROM migrations WHERE name = 'control'`);
  expect(steps).toHaveLength(MIGRATIONS.control.length);
});
