/**
 * Regular expressions that cannot be made slow. The built-in engine tries alternatives one after the
 * other, and `^(a+)+$` keeps it busy for minutes on 32 characters. This one follows all of them at
 * once (Thompson's construction), so its work is at most the size of the pattern times the length of
 * the text. Same syntax and meaning as JavaScript with the `u` flag, less what cannot work this way:
 * lookaround and backreferences, and \b.
 */
import { type CharacterSet, readCharacters } from "./characters.ts";
import type { Work } from "./work.ts";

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

/** Throws an Error that says what is wrong with the pattern, or TooMuchWork. */
export function compilePattern(source: string, compiling: Work): Pattern {
  if (source.length > MAX_LENGTH) throw new Error(`is longer than ${MAX_LENGTH} characters`);
  const states: State[] = [{ kind: "match", next: [] }];
  const start = build(parse(source, compiling), 0, states, compiling);
  const costs = states.map(({ next, set }) => 3 + next.length + (set?.cost ?? 0));

  // Which step last visited a state, so that each is followed once per character. Steps are counted
  // across texts, which saves clearing this for each of them.
  const visited = new Float64Array(states.length);
  let step = 0;
  return (text, work) => {
    let waiting: State[] = [];
    for (let at = 0; ; ) {
      step++;
      work.spend(CHARACTER_COST);
      const reached: State[] = [];
      const pending = [start];
      const codePoint = text.codePointAt(at);
      // First what the previous character led to, then a new attempt from here.
      for (const state of waiting) pending.push(state.next[0] as number);
      while (pending.length) {
        const index = pending.pop() as number;
        if (visited[index] === step) continue;
        visited[index] = step;
        work.spend(costs[index] as number);
        const { kind, next, set } = states[index] as State;
        if (kind === "match") return true;
        if (kind === "one") {
          if (codePoint !== undefined && set?.has(codePoint)) reached.push(states[index] as State);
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
}

/** Adds the states for `node`, followed by state `next`. Returns where they start. */
function build(node: Node, next: number, states: State[], compiling: Work): number {
  const then = (part: Node, after: number) => build(part, after, states, compiling);
  const add = (state: State): number => {
    compiling.spend(STATE_COST + state.next.length);
    if (states.length >= MAX_STATES)
      throw new Error("is too large with its repeats written out. Use minLength and maxLength");
    return states.push(state) - 1;
  };
  switch (node.kind) {
    case "one":
      return add({ kind: "one", set: node.set, next: [next] });
    case "start":
    case "end":
      return add({ kind: node.kind, next: [next] });
    case "all":
      return node.parts.reduceRight((after, part) => then(part, after), next);
    case "any":
      return add({ kind: "fork", next: node.parts.map((part) => then(part, next)) });
    case "repeat": {
      let first = next;
      // Every copy adds a state, even of an empty part, so that the limit also bounds this loop.
      if (node.max === Number.POSITIVE_INFINITY) {
        const loop: State = { kind: "fork", next: [] };
        first = add(loop);
        loop.next = [then(node.part, first), next];
      } else
        for (let copy = node.min; copy < node.max; copy++)
          first = add({ kind: "fork", next: [then(node.part, first), next] });
      for (let copy = 0; copy < node.min; copy++)
        first = add({ kind: "fork", next: [then(node.part, first)] });
      return first;
    }
  }
}

const QUANTIFIER = /(?:[*+?]|\{(\d{1,6})(,(\d{1,6})?)?\})\??/y;

function parse(source: string, compiling: Work): Node {
  let at = 0;
  const isNext = (text: string) => source.startsWith(text, at);
  const quantifier = () => {
    QUANTIFIER.lastIndex = at;
    return QUANTIFIER.exec(source);
  };

  function alternatives(): Node {
    const parts = [sequence()];
    while (isNext("|")) {
      at++;
      parts.push(sequence());
    }
    return parts.length === 1 ? (parts[0] as Node) : { kind: "any", parts };
  }

  function sequence(): Node {
    compiling.spend(TOKEN_COST);
    const parts: Node[] = [];
    while (at < source.length && !isNext("|") && !isNext(")")) parts.push(repeated());
    return { kind: "all", parts };
  }

  function repeated(): Node {
    compiling.spend(TOKEN_COST);
    const part = single();
    const found = quantifier();
    if (!found) return part;
    if (part.kind === "start" || part.kind === "end") throw new Error("repeats ^ or $");
    const [text, count, comma, most] = found;
    at += text.length;
    if (quantifier()) throw new Error("has two repeats in a row");
    const isEndless = count ? comma && !most : !text.startsWith("?");
    const min = count ? Number(count) : text.startsWith("+") ? 1 : 0;
    const max = isEndless ? Number.POSITIVE_INFINITY : count ? Number(most ?? count) : 1;
    if (max < min) throw new Error(`has a repeat with its numbers out of order: ${text}`);
    return { kind: "repeat", part, min, max };
  }

  function single(): Node {
    if (isNext("(")) {
      if (isNext("(?") && !isNext("(?:"))
        throw new Error(
          "uses (?, which works only as (?:. Lookahead, lookbehind and named groups are not supported",
        );
      at += isNext("(?:") ? 3 : 1;
      const inside = alternatives();
      if (!isNext(")")) throw new Error("has a ( that is not closed");
      at++;
      return inside;
    }
    if (isNext("^") || isNext("$")) return { kind: source[at++] === "^" ? "start" : "end" };
    const { set, end } = readCharacters(source, at, compiling);
    at = end;
    return { kind: "one", set };
  }

  const pattern = alternatives();
  if (at < source.length) throw new Error("has a ) without its (");
  return pattern;
}
