import { AccessError, type People as Client } from "@agent-access/client";
import { layerFrom } from "@agent-access/client/effect";
import { Cause, Effect, Exit, Layer } from "effect";
import { expect, test } from "vitest";
import { isSiteError, refuse } from "../src/errors.ts";
import { peopleLayer } from "../src/people.ts";
import { People } from "../src/who.ts";

/** What asking who is signed in ends with, when Agent Access fails like this. */
async function refusedWith(error: unknown) {
  const people = { identity: () => Promise.reject(error) } as Partial<Client> as Client;
  const exit = await Effect.runPromiseExit(
    Effect.flatMap(People, ({ identity }) => identity("ann")).pipe(
      Effect.provide(Layer.provide(peopleLayer, layerFrom(people))),
    ),
  );
  return Exit.isFailure(exit) ? Cause.squash(exit.cause) : null;
}

test("a refusal by Agent Access is one of ours, and a bug is not", async () => {
  const known = await refusedWith(new AccessError("not_found", "No such person."));
  expect(known).toMatchObject({ code: "not_found", status: 404, message: "No such person." });
  // A kind that this project does not have refuses, whatever it means.
  const other = Object.assign(new AccessError("not_found", "New rule."), { code: "over_limit" });
  expect(await refusedWith(other)).toMatchObject({ code: "forbidden", status: 403 });
  const newer = Object.assign(new AccessError("not_found", "New rule."), { code: "constructor" });
  expect(await refusedWith(newer)).toMatchObject({ code: "upstream", status: 502 });
  expect(isSiteError(await refusedWith(new TypeError("x is undefined")))).toBe(false);
  expect(isSiteError(refuse("conflict", "Somebody was first."))).toBe(true);
});
