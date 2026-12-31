/** Work of a library, the disk or a store, which answers with a promise. */
import { Effect, Schema } from "effect";

/** It said no. `cause` is what it said, and may hold what somebody wrote. */
export class LibraryFailed extends Schema.TaggedError<
  LibraryFailed,
  { readonly brand: unique symbol }
>()("LibraryFailed", { cause: Schema.Unknown }) {}

/** For work that may fail in a way that we can do something about. */
export const attempt = <A>(
  work: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, LibraryFailed> =>
  Effect.tryPromise({ try: work, catch: (cause) => new LibraryFailed({ cause }) });

/** For work that has no reason to fail. If it does, that is logged, and the caller hears of a fault. */
export const certain = <A>(work: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A> =>
  Effect.catchTag(attempt(work), "LibraryFailed", ({ cause }) => Effect.die(cause));

/** Lets go of an answer that nobody reads to its end. */
export const discard = ({ body }: Response): Effect.Effect<void> =>
  body ? certain(() => body.cancel()) : Effect.void;
