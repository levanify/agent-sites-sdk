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
  spend(steps: number): void {
    this.#left -= steps;
    if (this.#left < 0) throw new TooMuchWork();
  }
}

export class TooMuchWork extends Error {
  override name = "TooMuchWork";
}
