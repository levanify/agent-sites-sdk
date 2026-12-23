/**
 * Regular expressions that cannot be made slow. The built-in engine tries alternatives one after the
 * other, and `^(a+)+$` keeps it busy for minutes on 32 characters. This one follows all of them at
 * once (Thompson's construction), so its work is at most the size of the pattern times the length of
 * the text. Same syntax and meaning as JavaScript with the `u` flag, less what cannot work this way:
 * lookaround and backreferences, and \b.
 */
import type { Work } from "./work.ts";

export type Pattern = (text: string, work: Work) => boolean;

const MAX_LENGTH = 1_000;
/** After writing out counted repeats: `a{100}` is 200 states. */
const MAX_STATES = 2_000;

type Node =
  | { kind: "one"; is: (codePoint: number) => boolean }
  | { kind: "start" | "end" }
  | { kind: "all" | "any"; parts: Node[] }
  | { kind: "repeat"; part: Node; min: number; max: number };

/** `next` holds the states that follow; only `one` consumes a character. */
interface State {
  kind: "one" | "start" | "end" | "fork" | "match";
  is?: (codePoint: number) => boolean;
  next: number[];
}

/** Throws an Error that says what is wrong with the pattern, or TooMuchWork. */
export function compilePattern(source: string, compiling: Work): Pattern {
  if (source.length > MAX_LENGTH) throw new Error(`is longer than ${MAX_LENGTH} characters`);
  const states: State[] = [{ kind: "match", next: [] }];
  const start = build(parse(source, compiling), 0, states);
  compiling.spend(states.length);

  return (text, work) => {
    work.spend(states.length >> 4);
    // Which step last visited a state, so that each is followed once per character.
    const visited = new Int32Array(states.length).fill(-1);
    let waiting: State[] = [];
    let step = 0;
    for (let at = 0; ; step++) {
      const reached: State[] = [];
      const pending = [start];
      const codePoint = text.codePointAt(at);
      // First what the previous character led to, then a new attempt from here.
      for (const state of waiting) pending.push(...state.next);
      while (pending.length) {
        const index = pending.pop() as number;
        if (visited[index] === step) continue;
        visited[index] = step;
        const state = states[index] as State;
        work.spend(state.next.length + 1);
        if (state.kind === "match") return true;
        if (state.kind === "one") {
          if (codePoint !== undefined && state.is?.(codePoint)) reached.push(state);
        } else if (
          state.kind === "fork" ||
          (state.kind === "start" && at === 0) ||
          (state.kind === "end" && at === text.length)
        )
          pending.push(...state.next);
      }
      if (codePoint === undefined) return false;
      waiting = reached;
      at += codePoint > 0xffff ? 2 : 1;
    }
  };
}

/** Adds the states for `node`, followed by state `next`. Returns where they start. */
function build(node: Node, next: number, states: State[]): number {
  const add = (state: State): number => {
    if (states.length >= MAX_STATES)
      throw new Error("is too large with its repeats written out. Use minLength and maxLength");
    return states.push(state) - 1;
  };
  switch (node.kind) {
    case "one":
      return add({ kind: "one", is: node.is, next: [next] });
    case "start":
    case "end":
      return add({ kind: node.kind, next: [next] });
    case "all":
      return node.parts.reduceRight((after, part) => build(part, after, states), next);
    case "any":
      return add({ kind: "fork", next: node.parts.map((part) => build(part, next, states)) });
    case "repeat": {
      let first = next;
      // Every copy adds a state, even of an empty part, so that the limit also bounds this loop.
      if (node.max === Number.POSITIVE_INFINITY) {
        const loop: State = { kind: "fork", next: [] };
        first = add(loop);
        loop.next = [build(node.part, first, states), next];
      } else
        for (let copy = node.min; copy < node.max; copy++)
          first = add({ kind: "fork", next: [build(node.part, first, states), next] });
      for (let copy = 0; copy < node.min; copy++)
        first = add({ kind: "fork", next: [build(node.part, first, states)] });
      return first;
    }
  }
}

/** One character that is not itself, as the built-in engine writes it: `.`, `\d`, `\u{1F600}`, `[a-z]`. */
const CLASS =
  /^(?:\.|\\(?:[dDwWsSnrtfv0]|x[0-9a-f]{2}|u[0-9a-f]{4}|u\{[0-9a-f]+\}|p\{[\w=]+\}|[^a-z0-9])|\[(?:\\[\s\S]|[^\]\\])*\])/iu;
const QUANTIFIER = /^(?:[*+?]|\{(\d{1,6})(,(\d{1,6})?)?\})\??/;

function parse(source: string, compiling: Work): Node {
  let rest = source;
  const take = (text: string) => {
    rest = rest.slice(text.length);
  };

  function alternatives(): Node {
    const parts = [sequence()];
    while (rest.startsWith("|")) {
      take("|");
      parts.push(sequence());
    }
    return parts.length === 1 ? (parts[0] as Node) : { kind: "any", parts };
  }

  function sequence(): Node {
    const parts: Node[] = [];
    while (rest && !rest.startsWith("|") && !rest.startsWith(")")) parts.push(repeated());
    return { kind: "all", parts };
  }

  function repeated(): Node {
    const part = single();
    const quantifier = QUANTIFIER.exec(rest);
    if (!quantifier) return part;
    if (part.kind === "start" || part.kind === "end") throw new Error("repeats ^ or $");
    const [text, count, comma, most] = quantifier;
    take(text);
    if (QUANTIFIER.test(rest)) throw new Error("has two repeats in a row");
    const min = count ? Number(count) : text.startsWith("+") ? 1 : 0;
    const max = count
      ? comma
        ? most
          ? Number(most)
          : Number.POSITIVE_INFINITY
        : min
      : text.startsWith("?")
        ? 1
        : Number.POSITIVE_INFINITY;
    if (max < min) throw new Error(`has a repeat with its numbers out of order: ${text}`);
    return { kind: "repeat", part, min, max };
  }

  function single(): Node {
    if (rest.startsWith("(")) {
      if (/^\(\?(?!:)/.test(rest))
        throw new Error(
          "uses (?, which works only as (?:. Lookahead, lookbehind and named groups are not supported",
        );
      take(rest.startsWith("(?:") ? "(?:" : "(");
      const inside = alternatives();
      if (!rest.startsWith(")")) throw new Error("has a ( that is not closed");
      take(")");
      return inside;
    }
    if (rest.startsWith("^") || rest.startsWith("$")) {
      const kind = rest.startsWith("^") ? "start" : "end";
      take("^");
      return { kind };
    }
    const text = CLASS.exec(rest)?.[0];
    if (text) {
      take(text);
      compiling.spend(ASCII);
      return { kind: "one", is: characterClass(text) };
    }
    const literal = String.fromCodePoint(rest.codePointAt(0) as number);
    if ("\\[]{}*+?".includes(literal))
      throw new Error(
        `cannot be read from "${rest.slice(0, 12)}" on. Put \\ before a character that is meant as itself; \\b and backreferences are not supported`,
      );
    take(literal);
    const codePoint = literal.codePointAt(0);
    return { kind: "one", is: (other) => other === codePoint };
  }

  const pattern = alternatives();
  if (rest) throw new Error("has a ) without its (");
  return pattern;
}

const ASCII = 128;

/** The built-in engine decides about one character at a time, where it has nothing to try twice. */
function characterClass(text: string): (codePoint: number) => boolean {
  if (/\\u(?:\{0*)?d[89a-f]/i.test(text))
    throw new Error("writes a character as half of a surrogate pair. Use the character itself");
  let native: RegExp;
  try {
    native = new RegExp(`^${text}$`, "u");
  } catch {
    throw new Error(`has a part that cannot be read: ${text.slice(0, 40)}`);
  }
  const ascii = Array.from({ length: ASCII }, (_, code) => native.test(String.fromCharCode(code)));
  return (codePoint) => ascii[codePoint] ?? native.test(String.fromCodePoint(codePoint));
}
