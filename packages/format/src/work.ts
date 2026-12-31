import { Result, Schema } from "effect";

export class TooMuchWork extends Schema.TaggedError<
  TooMuchWork,
  { readonly brand: unique symbol }
>()("TooMuchWork", {}) {}

/**
 * A budget in steps instead of time, so that every host gives up at the same point. One step stands
 * for about 10 ns on a laptop. Whoever does work for a stranger's schema, pattern or document
 * charges what it costs before doing it, so whatever they say, the work ends.
 */
export class Work {
  #left: number;
  constructor(steps: number) {
    this.#left = steps;
  }
  /** Whether the work may go on. Whoever is told no stops, and what it found so far means nothing. */
  spend(steps: number): boolean {
    this.#left -= steps;
    return this.#left >= 0;
  }
  get left(): number {
    return this.#left;
  }
  /** What was found, unless the work had to stop. */
  done<A>(found: A): Result.Result<A, TooMuchWork> {
    return this.#left >= 0 ? Result.succeed(found) : Result.fail(new TooMuchWork());
  }
  /** `spend` for whoever works in steps of `Result.gen`. */
  charge(steps: number): Result.Result<void, TooMuchWork> {
    return this.spend(steps) ? Result.void : Result.fail(new TooMuchWork());
  }
}
