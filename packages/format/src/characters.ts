/**
 * Which characters `.`, `\d`, `\p{L}` or `[a-z]` stands for. Kept as sorted ranges and not handed to
 * the built-in engine, which takes 100 ms to prepare a class that repeats `\p{L}` two hundred times.
 */
import { Result, Schema } from "effect";
import { TooMuchWork, type Work } from "./work.ts";

/** `says` goes on after "the pattern". */
export class BadPattern extends Schema.TaggedError<BadPattern, { readonly brand: unique symbol }>()(
  "BadPattern",
  { says: Schema.String },
) {}
export type Compiled<A> = Result.Result<A, BadPattern | TooMuchWork>;

export interface CharacterSet {
  has(codePoint: number): boolean;
  /** Steps of asking once. */
  cost: number;
}

/** From and to, both included. */
type Range = [number, number];
interface Atom {
  end: number;
  ranges: Range[];
  property?: { name: string; is: boolean };
}

const LAST = 0x10ffff;
const DIGIT: Range[] = [[48, 57]];
const WORD: Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]]; // biome-ignore format: a table
const SPACE: Range[] = [[9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]]; // biome-ignore format: a table
const LINE_END: Range[] = [[10, 10], [13, 13], [0x2028, 0x2029]]; // biome-ignore format: a table

const outside = (ranges: Range[]): Range[] =>
  [[-1, -1] as Range, ...ranges]
    .map(([, to], index): Range => [to + 1, (ranges[index]?.[0] ?? LAST + 1) - 1])
    .filter(([from, to]) => from <= to);

const SHORTHANDS: Record<string, Range[]> = {
  d: DIGIT,
  D: outside(DIGIT),
  w: WORD,
  W: outside(WORD),
  s: SPACE,
  S: outside(SPACE),
};
const CONTROLS: Record<string, number> = { t: 9, n: 10, v: 11, f: 12, r: 13 };

const ESCAPE =
  /\\(?:(?<shorthand>[dDwWsS])|(?<control>[tnvfr])|(?<nul>0(?!\d))|c(?<letter>[A-Za-z])|x(?<byte>[0-9A-Fa-f]{2})|u(?<unit>[0-9A-Fa-f]{4})|u\{(?<code>[0-9A-Fa-f]+)\}|(?<not>[pP])\{(?<property>[A-Za-z0-9_=]{1,60})\}|(?<itself>[$^\\.*+?()[\]{}|/]))/y;

export const bad = (says: string) => Result.fail(new BadPattern({ says }));
const unreadable = (source: string, at: number) =>
  bad(
    `cannot be read from "${source.slice(at, at + 12)}" on. Put \\ before a character that is meant as itself; \\b and backreferences are not supported`,
  );

/** One character or escape at `at`. */
function readAtom(source: string, at: number, inClass: boolean): Compiled<Atom> {
  const one = (codePoint: number, end: number): Compiled<Atom> => {
    if (codePoint > LAST) return unreadable(source, at);
    if (end > at + 2 && codePoint >= 0xd800 && codePoint <= 0xdfff)
      return bad("writes a character as half of a surrogate pair. Use the character itself");
    return Result.succeed({ end, ranges: [[codePoint, codePoint]] });
  };
  const codePoint = source.codePointAt(at) as number;
  if (source[at] !== "\\") return one(codePoint, at + String.fromCodePoint(codePoint).length);
  if (inClass && source[at + 1] === "-") return one(45, at + 2);
  if (inClass && source[at + 1] === "b") return one(8, at + 2);

  ESCAPE.lastIndex = at;
  const found = ESCAPE.exec(source);
  if (!found) return unreadable(source, at);
  const end = at + found[0].length;
  const { shorthand, control, letter, byte, unit, code, not, property, itself } =
    found.groups as Record<string, string | undefined>;
  const hex = byte ?? unit ?? code;
  if (shorthand) return Result.succeed({ end, ranges: SHORTHANDS[shorthand] as Range[] });
  if (property)
    return Result.succeed({ end, ranges: [], property: { name: property, is: not === "p" } });
  if (control) return one(CONTROLS[control] as number, end);
  if (letter) return one(letter.charCodeAt(0) % 32, end);
  if (hex) return one(Number.parseInt(hex, 16), end);
  return one(itself ? itself.charCodeAt(0) : 0, end);
}

/** Reads `.`, a character, an escape or a class that starts at `at`. */
export function readCharacters(
  source: string,
  at: number,
  compiling: Work,
): Compiled<{ set: CharacterSet; end: number }> {
  const read = (atoms: Atom[], ranges: Range[], isNegated: boolean, end: number) =>
    Result.map(characterSet(atoms, ranges, isNegated, compiling), (set) => ({ set, end }));
  if (!compiling.spend(ATOM_COST)) return Result.fail(new TooMuchWork());
  if (source[at] === ".") return read([], outside(LINE_END), false, at + 1);
  if (source[at] !== "[") {
    if ("]{}*+?".includes(source[at] as string)) return unreadable(source, at);
    return Result.flatMap(readAtom(source, at, false), (atom) => read([atom], [], false, atom.end));
  }

  const isNegated = source[at + 1] === "^";
  let next = at + (isNegated ? 2 : 1);
  const atoms: Atom[] = [];
  const ranges: Range[] = [];
  // Not a generator, because there can be hundreds of thousands of these in one site.json.
  while (source[next] !== "]") {
    if (next >= source.length) return unreadable(source, at);
    if (!compiling.spend(ATOM_COST)) return Result.fail(new TooMuchWork());
    const from = readAtom(source, next, true);
    if (Result.isFailure(from)) return Result.fail(from.failure);
    next = from.success.end;
    if (source[next] !== "-" || source[next + 1] === "]" || next + 1 >= source.length) {
      atoms.push(from.success);
      continue;
    }
    const to = readAtom(source, next + 1, true);
    if (Result.isFailure(to)) return Result.fail(to.failure);
    const both = [from.success.ranges, to.success.ranges];
    const [first, last] = [both[0]?.[0]?.[0], both[1]?.[0]?.[1]];
    const isRange = both.every(
      ([range, ...more]) => range && range[0] === range[1] && !more.length,
    );
    if (!isRange || first === undefined || last === undefined || first > last)
      return unreadable(source, at);
    ranges.push([first, last]);
    next = to.success.end;
  }
  return read(atoms, ranges, isNegated, next + 1);
}

const ATOM_COST = 50;
const PROPERTY_COMPILE_COST = 50_000;
const PROPERTY_COST = 8;

/** Properties such as `L` come from the built-in engine, each prepared once per process. */
const PROPERTIES = new Map<string, RegExp>();

const propertyTest = (name: string, compiling: Work) =>
  Result.gen(function* () {
    // Also when it is known already, so that a pattern costs the same everywhere.
    yield* compiling.charge(PROPERTY_COMPILE_COST);
    const known = PROPERTIES.get(name);
    if (known) return known;
    const test = yield* Result.try({
      try: () => new RegExp(`^\\p{${name}}$`, "u"),
      catch: () => new BadPattern({ says: `uses \\p{${name}}, and there is no such property` }),
    });
    PROPERTIES.set(name, test);
    return test;
  });

const characterSet = (atoms: Atom[], more: Range[], isNegated: boolean, compiling: Work) =>
  Result.gen(function* () {
    const ranges: Range[] = [];
    for (const [from, to] of [...more, ...atoms.flatMap((atom) => atom.ranges)].sort(
      ([a], [b]) => a - b,
    )) {
      const last = ranges.at(-1);
      if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
      else ranges.push([from, to]);
    }
    const names = new Map(
      atoms.flatMap(({ property }) =>
        property ? [[`${property.is}${property.name}`, property]] : [],
      ),
    );
    const properties: { is: boolean; test: RegExp }[] = [];
    for (const { name, is } of names.values())
      properties.push({ is, test: yield* propertyTest(name, compiling) });
    return {
      has(codePoint: number) {
        let low = 0;
        let high = ranges.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if ((ranges[middle] as Range)[1] < codePoint) low = middle + 1;
          else high = middle;
        }
        const inRanges = low < ranges.length && (ranges[low] as Range)[0] <= codePoint;
        const isIn =
          inRanges ||
          (properties.length > 0 &&
            properties.some(({ is, test }) => test.test(String.fromCodePoint(codePoint)) === is));
        return isIn !== isNegated;
      },
      cost: 1 + (Math.log2(ranges.length + 1) >> 1) + PROPERTY_COST * properties.length,
    };
  });
