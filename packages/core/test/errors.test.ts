import { AccessError } from "@agent-access/client";
import { expect, test } from "vitest";
import { expected, SiteError } from "../src/errors.ts";

test("a refusal by Agent Access is one of ours, and a bug is not", () => {
  const ours = new SiteError("conflict", "Somebody was first.", { currentVersion: 7 });
  expect(expected(ours)).toBe(ours);
  expect(expected(new AccessError("not_found", "No such person."))).toMatchObject({
    ...{ code: "not_found", status: 404, message: "No such person." },
  });
  // A kind that this release does not know refuses, whatever it means.
  const newer = new AccessError("not_found", "New rule.");
  Object.assign(newer, { code: "constructor" });
  expect(expected(newer)).toMatchObject({ code: "forbidden", status: 403 });
  expect(expected(new TypeError("x is undefined"))).toBeNull();
});
