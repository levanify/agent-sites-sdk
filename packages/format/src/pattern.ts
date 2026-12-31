/**
 * Regular expressions that cannot be made slow. The built-in engine tries alternatives one after the
 * other, and `^(a+)+$` keeps it busy for minutes on 32 characters. This one follows all of them at
 * once (Thompson's construction), so its work is at most the size of the pattern times the length of
 * the text. Same syntax and meaning as JavaScript with the `u` flag, less what cannot work this way:
 * lookaround and backreferences, and \b.
 */
import { Result } from "effect";
import { bad, type CharacterSet, type Compiled, readCharacters } from "./characters.ts";
import type { Work } from "./work.ts";

/** Its answer means nothing once `work` has stopped it. */
export type Pattern = (text: string, work: Work) => boolean;

const MAX_LENGTH = 1_000;
/** After writing out counted repeats: `a{100}` is 200 states. */
const MAX_STATES = 2_000;

type Node =
  | { kind: "one"; set: CharacterSet }
  | { kind: "start" | "end" }
  | { kind: "all" | "any"; parts: Node[] }
  | { kind: "repeat"; part: Node; min: number; max: number };

/** `next` holds the states that follow; only `one` consumes a character. */
interface State {
  kind: "one" | "start" | "end" | "fork" | "match";
  set?: CharacterSet;
  next: number[];
}

const TOKEN_COST = 50;
const STATE_COST = 20;
/** Of each character of the text, on top of the states it leads to. */
const CHARACTER_COST = 4;

export const compilePattern = (source: string, compiling: Work) =>
  Result.gen(function* () {
    if (source.length > MAX_LENGTH) return yield* bad(`is longer than ${MAX_LENGTH} characters`);
    const states: State[] = [{ kind: "match", next: [] }];
    const start = yield* build(yield* parse(source, compiling), 0, states, compiling);
    const costs = states.map(({ next, set }) => 3 + next.length + (set?.cost ?? 0));

    // Which step last visited a state, so that each is followed once per character. Steps are counted
    // across texts, which saves clearing this for each of them.
    const visited = new Float64Array(states.length);
    let step = 0;
    const matches: Pattern = (text, work) => {
      let waiting: State[] = [];
      for (let at = 0; ; ) {
        step++;
        if (!work.spend(CHARACTER_COST)) return false;
        const reached: State[] = [];
        const pending = [start];
        const codePoint = text.codePointAt(at);
        // First what the previous character led to, then a new attempt from here.
        for (const state of waiting) pending.push(state.next[0] as number);
        while (pending.length) {
          const index = pending.pop() as number;
          if (visited[index] === step) continue;
          visited[index] = step;
          if (!work.spend(costs[index] as number)) return false;
          const { kind, next, set } = states[index] as State;
          if (kind === "match") return true;
          if (kind === "one") {
            if (codePoint !== undefined && set?.has(codePoint))
              reached.push(states[index] as State);
          } else if (
            kind === "fork" ||
            (kind === "start" && at === 0) ||
            (kind === "end" && at === text.length)
          )
            for (const other of next) pending.push(other);
        }
        if (codePoint === undefined) return false;
        waiting = reached;
        at += codePoint > 0xffff ? 2 : 1;
      }
    };
    return matches;
  });

/** Adds the states for `node`, followed by state `next`. Returns where they start. */
const build: (node: Node, next: number, states: State[], compiling: Work) => Compiled<number> = (
  node,
  next,
  states,
  compiling,
) =>
  Result.gen(function* () {
    const then = (part: Node, after: number) => build(part, after, states, compiling);
    const add = (state: State): Compiled<number> => {
      const charged = compiling.charge(STATE_COST + state.next.length);
      if (Result.isFailure(charged)) return Result.fail(charged.failure);
      return states.length >= MAX_STATES
        ? bad("is too large with its repeats written out. Use minLength and maxLength")
        : Result.succeed(states.push(state) - 1);
    };
    switch (node.kind) {
      case "one":
        return yield* add({ kind: "one", set: node.set, next: [next] });
      case "start":
      case "end":
        return yield* add({ kind: node.kind, next: [next] });
      case "all": {
        let after = next;
        for (const part of node.parts.toReversed()) after = yield* then(part, after);
        return after;
      }
      case "any": {
        const starts: number[] = [];
        for (const part of node.parts) starts.push(yield* then(part, next));
        return yield* add({ kind: "fork", next: starts });
      }
      case "repeat": {
        let first = next;
        // Every copy adds a state, even of an empty part, so that the limit also bounds this loop.
        if (node.max === Number.POSITIVE_INFINITY) {
          const loop: State = { kind: "fork", next: [] };
          first = yield* add(loop);
          loop.next = [yield* then(node.part, first), next];
        } else
          for (let copy = node.min; copy < node.max; copy++)
            first = yield* add({ kind: "fork", next: [yield* then(node.part, first), next] });
        for (let copy = 0; copy < node.min; copy++)
          first = yield* add({ kind: "fork", next: [yield* then(node.part, first)] });
        return first;
      }
    }
  });

const QUANTIFIER = /(?:[*+?]|\{(\d{1,6})(,(\d{1,6})?)?\})\??/y;

const parse = (source: string, compiling: Work) =>
  Result.gen(function* () {
    let at = 0;
    const isNext = (text: string) => source.startsWith(text, at);
    const quantifier = () => {
      QUANTIFIER.lastIndex = at;
      return QUANTIFIER.exec(source);
    };

    const alternatives: () => Compiled<Node> = () =>
      Result.gen(function* () {
        const parts = [yield* sequence()];
        while (isNext("|")) {
          at++;
          parts.push(yield* sequence());
        }
        return parts.length === 1 ? (parts[0] as Node) : { kind: "any", parts };
      });

    const sequence: () => Compiled<Node> = () =>
      Result.gen(function* () {
        yield* compiling.charge(TOKEN_COST);
        const parts: Node[] = [];
        while (at < source.length && !isNext("|") && !isNext(")")) parts.push(yield* repeated());
        return { kind: "all", parts };
      });

    const repeated: () => Compiled<Node> = () =>
      Result.gen(function* () {
        yield* compiling.charge(TOKEN_COST);
        const part = yield* single();
        const found = quantifier();
        if (!found) return part;
        if (part.kind === "start" || part.kind === "end") return yield* bad("repeats ^ or $");
        const [text, count, comma, most] = found;
        at += text.length;
        if (quantifier()) return yield* bad("has two repeats in a row");
        const isEndless = count ? comma && !most : !text.startsWith("?");
        const min = count ? Number(count) : text.startsWith("+") ? 1 : 0;
        const max = isEndless ? Number.POSITIVE_INFINITY : count ? Number(most ?? count) : 1;
        if (max < min) return yield* bad(`has a repeat with its numbers out of order: ${text}`);
        return { kind: "repeat", part, min, max };
      });

    const single: () => Compiled<Node> = () =>
      Result.gen(function* () {
        if (isNext("(")) {
          if (isNext("(?") && !isNext("(?:"))
            return yield* bad(
              "uses (?, which works only as (?:. Lookahead, lookbehind and named groups are not supported",
            );
          at += isNext("(?:") ? 3 : 1;
          const inside = yield* alternatives();
          if (!isNext(")")) return yield* bad("has a ( that is not closed");
          at++;
          return inside;
        }
        if (isNext("^") || isNext("$")) return { kind: source[at++] === "^" ? "start" : "end" };
        const { set, end } = yield* readCharacters(source, at, compiling);
        at = end;
        return { kind: "one", set };
      });

    const pattern = yield* alternatives();
    if (at < source.length) return yield* bad("has a ) without its (");
    return pattern;
  });
