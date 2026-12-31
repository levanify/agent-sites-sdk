import { expect, test } from "vitest";
import { MIGRATIONS, type Schema } from "../src/db/schema.ts";
import { sql } from "../src/db/sql.ts";
import { all, hashBytes, migrate } from "./promises.ts";
import { memorySql } from "./support.ts";

/** Steps that servers out there have applied, by the first characters of their SHA-256. */
const SHIPPED: Record<Schema, string[]> = {
  control: ["68f5defd6fd1bfb2", "ab67a34e08ab1c56", "aefca2a3f4f5b99a"],
  site_data: ["504bccd9fcc9cdbc"],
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
    sql`INSERT INTO sites (id, slug, name, draft_version, created_at, updated_at)
      VALUES ('s1', 'trip', 'Trip', 0, ${at}, ${at})`,
  ]);
  await Promise.all([migrate(db, "control"), migrate(db, "control")]);
  await migrate(db, "control");
  expect(await all(db, sql`SELECT slug FROM sites`)).toEqual([{ slug: "trip" }]);
  const steps = await all(db, sql`SELECT step FROM migrations WHERE name = 'control'`);
  expect(steps).toHaveLength(MIGRATIONS.control.length);
});

test("of two servers that take the same step at once, one does it", async () => {
  const db = memorySql();
  // Unlike a table that is made twice, nothing in the step itself would stop the second one.
  const steps = [["CREATE TABLE IF NOT EXISTS seen (at TEXT)", "INSERT INTO seen VALUES ('now')"]];
  await Promise.all([migrate(db, "control", steps), migrate(db, "control", steps)]);
  expect(await all(db, sql`SELECT * FROM seen`)).toHaveLength(1);
});
