import { Cause, Effect, Exit } from "effect";
import { expect, test, vi } from "vitest";
import { attempt, certain, discard, LibraryFailed } from "../src/library.ts";
import { contained, logs } from "../src/log.ts";

const said = new Error("connection lost while writing hunter2");
const broken = () => Promise.reject(said);

test("what a library says no to is an error to deal with, or a fault with its first cause", async () => {
  expect(await Effect.runPromise(attempt(() => Promise.resolve(1)))).toBe(1);
  const failed = await Effect.runPromise(Effect.flip(attempt(broken)));
  expect(failed).toBeInstanceOf(LibraryFailed);
  expect(failed.cause).toBe(said);

  const exit = await Effect.runPromiseExit(certain(broken));
  expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(said);
});

test("an answer that nobody reads is let go, also one without a body", async () => {
  const gone = vi.fn();
  await Effect.runPromise(discard(new Response(new ReadableStream({ cancel: gone }))));
  expect(gone).toHaveBeenCalledOnce();
  await Effect.runPromise(discard(new Response(null)));
});

test("a piece of work that fails stops nothing, and its text stays out of the log", async () => {
  const lines: unknown[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...line) => void lines.push(...line));
  const work = contained("The trash was not purged", certain(broken), 0);
  expect(await Effect.runPromise(Effect.provide(work, logs))).toBe(0);
  spy.mockRestore();
  expect(lines).toEqual(["The trash was not purged: Error"]);
});
