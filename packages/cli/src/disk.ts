/** What the disk says no to, in its own words. */
import { Effect } from "effect";
import { failed } from "./errors.ts";

export const onDisk = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => failed((error as Error).message) });

/** Null when it is not there, or cannot be read. */
export const ifThere = <A>(work: () => Promise<A>) =>
  onDisk(work).pipe(Effect.orElseSucceed(() => null));
