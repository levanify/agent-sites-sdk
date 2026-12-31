import { expect, test } from "vitest";
import { guard, sql } from "../src/db/sql.ts";
import { GuardFailed } from "../src/ports.ts";
import { all } from "./promises.ts";
import { testPorts } from "./support.ts";

test("a failed guard undoes the whole batch; a passing one leaves no trace", async () => {
  const { control } = await testPorts();
  const add = (host: string) =>
    sql`INSERT INTO approved_hosts (site_id, host, approved_by, approved_at) VALUES ('s', ${host}, 'u', 't')`;
  await control.batch([guard(sql`1 = 1`), add("a.example")]);
  await expect(control.batch([add("b.example"), guard(sql`1 = 0`)])).rejects.toBeInstanceOf(
    GuardFailed,
  );
  expect(await all(control, sql`SELECT host FROM approved_hosts`)).toEqual([{ host: "a.example" }]);
  expect(await all(control, sql`SELECT * FROM guards`)).toEqual([]);
});
