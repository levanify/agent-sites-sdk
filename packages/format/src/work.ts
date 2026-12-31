import { Data, Result } from "effect";

export class TooMuchWork extends Data.TaggedError("TooMuchWork") {}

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
  /** Only below `within`, which is where the work ends when there are no steps left. */
  spend(steps: number): void {
    this.#left -= steps;
    if (this.#left < 0) throw new TooMuchWork();
  }
}

/** Runs what spends work, however deep down, and says when that was too much. */
export function within<A>(run: () => A): Result.Result<A, TooMuchWork> {
  try {
    return Result.succeed(run());
  } catch (error) {
    if (error instanceof TooMuchWork) return Result.fail(error);
    throw error;
  }
}
