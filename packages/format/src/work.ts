/**
 * A budget for checking documents, in small steps instead of time, so that every host gives up at
 * the same point. Whatever a schema and a document say, checking them ends when it is spent.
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
