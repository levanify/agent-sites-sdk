/**
 * What `schema` in site.json may say: a closed part of JSON Schema. Schemas are written by one person
 * and run by a server many share, so nothing here can grow beyond what is written out: no
 * references, patterns that run in linear time, and a budget over everything.
 */
import { Result } from "effect";
import type { Compiled } from "./characters.ts";
import { compilePattern, type Pattern } from "./pattern.ts";
import { type TooMuchWork, Work } from "./work.ts";

type Scalar = string | number | boolean | null;
const TYPES = ["string", "number", "integer", "boolean", "null", "array", "object"] as const;
type TypeName = (typeof TYPES)[number];

export interface DocumentSchema {
  type?: TypeName | TypeName[];
  enum?: Scalar[];
  const?: Scalar;
  anyOf?: DocumentSchema[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  items?: DocumentSchema;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, DocumentSchema>;
  required?: string[];
  additionalProperties?: boolean | DocumentSchema;
}

const MAX_DEPTH = 16;
const MAX_CHARACTERS = 32_000;
const MAX_PROBLEMS = 5;

const FORMATS = new Map<string, Pattern>(
  Object.entries({
    date: String.raw`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`,
    "date-time": String.raw`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?([Zz]|[+\-]([01]\d|2[0-3]):[0-5]\d)$`,
    email: String.raw`^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$`,
    uri: String.raw`^[A-Za-z][A-Za-z0-9+.\-]*:[^\s]+$`,
    uuid: "^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$",
  }).map(([name, source]) => [name, Result.getOrThrow(compilePattern(source, new Work(100_000)))]),
);

export interface SchemaProblem {
  path: (string | number)[];
  message: string;
}

type Report = (message: string, ...path: (string | number)[]) => void;
type Nested = (schema: unknown, ...path: (string | number)[]) => void;
type Check = (value: unknown, report: Report, nested: Nested, work: Work) => void;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is Scalar =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

const count = (value: unknown, report: Report) => {
  if (!Number.isInteger(value) || (value as number) < 0) report("must be a whole number from 0");
};
const number = (value: unknown, report: Report) => {
  if (typeof value !== "number") report("must be a number");
};
const note = () => {};

/** Every keyword there is, and what may stand in it. */
const KEYWORDS = new Map<string, Check>(
  Object.entries({
    type(value, report) {
      const names = Array.isArray(value) ? value : [value];
      if (!names.length || !names.every((name) => TYPES.includes(name)))
        report(`must be one or a list of ${TYPES.join(", ")}`);
    },
    enum(value, report) {
      if (!Array.isArray(value) || !value.length || !value.every(isScalar))
        report("must be a list of strings, numbers, booleans or null");
    },
    const(value, report) {
      if (!isScalar(value)) report("must be a string, number, boolean or null");
    },
    anyOf(value, report, nested) {
      if (!Array.isArray(value) || !value.length) return report("must be a list of schemas");
      for (const [index, option] of value.entries()) nested(option, index);
    },
    minLength: count,
    maxLength: count,
    pattern(value, report, _nested, work) {
      if (typeof value !== "string") return report("must be a string");
      const compiled = compilePattern(value, work);
      if (Result.isFailure(compiled) && compiled.failure._tag === "BadPattern")
        report(`the pattern ${compiled.failure.says}`);
    },
    format(value, report) {
      if (typeof value !== "string" || !FORMATS.has(value))
        report(`must be one of ${[...FORMATS.keys()].join(", ")}. Use "pattern" for others`);
    },
    minimum: number,
    maximum: number,
    exclusiveMinimum: number,
    exclusiveMaximum: number,
    multipleOf(value, report) {
      if (typeof value !== "number" || value <= 0) report("must be a number above 0");
    },
    items(value, _report, nested) {
      nested(value);
    },
    minItems: count,
    maxItems: count,
    properties(value, report, nested) {
      if (!isObject(value)) return report("must be an object of field names and schemas");
      for (const [name, property] of Object.entries(value)) nested(property, name);
    },
    required(value, report) {
      if (!Array.isArray(value) || !value.every((name) => typeof name === "string"))
        report("must be a list of field names");
    },
    additionalProperties(value, _report, nested) {
      if (typeof value !== "boolean") nested(value);
    },
    title: note,
    description: note,
    default: note,
    examples: note,
    $comment: note,
    $schema: note,
  } satisfies Record<string, Check>),
);

const INSTEAD = new Map([
  ["$ref", "Write the schema out where it is used."],
  ["$defs", "Write the schemas out where they are used."],
  ["definitions", "Write the schemas out where they are used."],
  ["oneOf", 'Use "anyOf".'],
  ["allOf", "Put everything in one schema."],
  ["nullable", 'Use a list of types, such as ["string", "null"].'],
]);

const NODE_COST = 50;

/** What keeps a schema from being used. Empty when it is fine. */
export function schemaProblems(
  schema: unknown,
  work: Work,
): Result.Result<SchemaProblem[], TooMuchWork> {
  const problems: SchemaProblem[] = [];
  const visit = (value: unknown, path: (string | number)[], depth: number) => {
    if (!work.spend(NODE_COST) || problems.length >= MAX_PROBLEMS) return;
    if (depth > MAX_DEPTH) {
      problems.push({ path, message: `schemas nest at most ${MAX_DEPTH} deep` });
      return;
    }
    if (!isObject(value)) {
      problems.push({ path, message: "must be a schema: an object with keywords such as type" });
      return;
    }
    for (const [keyword, content] of Object.entries(value)) {
      if (problems.length >= MAX_PROBLEMS || !work.spend(NODE_COST)) return;
      const check = KEYWORDS.get(keyword);
      if (check)
        check(
          content,
          (message, ...more) => problems.push({ path: [...path, keyword, ...more], message }),
          (inner, ...more) => visit(inner, [...path, keyword, ...more], depth + 1),
          work,
        );
      else
        problems.push({
          path,
          message: `the keyword ${JSON.stringify(keyword.slice(0, 40))} is not supported. ${INSTEAD.get(keyword) ?? `Use only ${[...KEYWORDS.keys()].join(", ")}.`}`,
        });
    }
  };
  if (!fits(schema))
    problems.push({
      path: [],
      message: `a schema has at most ${MAX_CHARACTERS} characters as JSON`,
    });
  else visit(schema, [], 1);
  return work.done(problems);
}

function fits(schema: unknown): boolean {
  // It fails for what is nested so deep that it cannot even be written.
  const written = Result.try(() => JSON.stringify(schema) ?? "");
  return Result.isSuccess(written) && written.success.length <= MAX_CHARACTERS;
}

/** One thing a schema asks of a value. Values of a kind it does not speak about hold. */
interface Test {
  holds(value: unknown, work: Work): boolean;
  /** Finishes "`field` must ...". Called only for what is reported, because it may be long. */
  wants(value: unknown): string;
  /** Nothing else is worth saying about a value of the wrong type or a text without end. */
  isFinal?: boolean;
}

/** A schema made ready, so that checking a value neither looks up keywords nor reads patterns. */
interface Rule {
  tests: Test[];
  items: Rule | null;
  properties: Map<string, Rule>;
  /** For fields that `properties` does not name; false forbids them. */
  others: Rule | boolean;
}

/** At most 200 characters, however long the values are. */
function list(values: Iterable<unknown>): string {
  let text = "";
  for (const value of values) {
    text += `${text && ", "}${JSON.stringify(typeof value === "string" ? value.slice(0, 200) : value)}`;
    if (text.length > 200) return `${text.slice(0, 200)}...`;
  }
  return text;
}

const onNumbers = (holds: (value: number) => boolean, wants: string): Test => ({
  holds: (value) => typeof value !== "number" || holds(value),
  wants: () => wants,
});
const onLists = (holds: (length: number) => boolean, wants: string): Test => ({
  holds: (value) => !Array.isArray(value) || holds(value.length),
  wants: () => wants,
});

/** One of these values. Finding it in a set costs reading the text once, however many there are. */
function oneOf(values: Scalar[], wants: string): Test {
  const set = new Set<unknown>(values);
  return {
    holds(value, work) {
      return (typeof value !== "string" || work.spend(value.length >> 2)) && set.has(value);
    },
    wants: () => `${wants} ${list(set)}`,
  };
}

/** What each keyword asks, in the order it is reported. */
const TESTS: {
  [K in keyof DocumentSchema]: (
    operand: Required<DocumentSchema>[K],
    work: Work,
  ) => Compiled<Test> | Test;
} = {
  type(operand) {
    const types = new Set(Array.isArray(operand) ? operand : [operand]);
    return {
      isFinal: true,
      holds(value) {
        for (const type of types) if (hasType(value, type)) return true;
        return false;
      },
      wants: () => `must be of type ${[...types].join(" or ")}`,
    };
  },
  enum: (values) => oneOf(values, "must be one of"),
  const: (value) => oneOf([value], "must be"),
  anyOf: (schemas, work) =>
    Result.map(Result.all(schemas.map((schema) => prepare(schema, work))), (options) => ({
      holds: (value, budget) => options.some((option) => check(option, value, budget, null, null)),
      wants: () => 'fits none of the schemas in "anyOf"',
    })),
  minLength: (least) => ({
    holds: (value, work) => typeof value !== "string" || hasCharacters(value, least, work),
    wants: () => `must have at least ${least} characters`,
  }),
  maxLength: (most) => ({
    isFinal: true,
    holds: (value, work) => typeof value !== "string" || !hasCharacters(value, most + 1, work),
    wants: () => `must have at most ${most} characters`,
  }),
  pattern: (source, work) =>
    Result.map(compilePattern(source, work), (matches) => ({
      holds: (value, budget) => typeof value !== "string" || matches(value, budget),
      wants: () => `must match the pattern ${source.slice(0, 200)}`,
    })),
  format: (name) => ({
    holds: (value, work) => typeof value !== "string" || FORMATS.get(name)?.(value, work) === true,
    wants: () => `must have the format ${name}`,
  }),
  minimum: (least) => onNumbers((value) => value >= least, `must be at least ${least}`),
  maximum: (most) => onNumbers((value) => value <= most, `must be at most ${most}`),
  exclusiveMinimum: (limit) => onNumbers((value) => value > limit, `must be more than ${limit}`),
  exclusiveMaximum: (limit) => onNumbers((value) => value < limit, `must be less than ${limit}`),
  multipleOf: (unit) =>
    onNumbers((value) => {
      // 0.3 / 0.1 is not a whole number to a computer, but near enough.
      const times = value / unit;
      return Math.abs(times - Math.round(times)) <= 1e-9 * Math.max(1, Math.abs(times));
    }, `must be a multiple of ${unit}`),
  minItems: (least) => onLists((length) => length >= least, `must have at least ${least} items`),
  maxItems: (most) => onLists((length) => length <= most, `must have at most ${most} items`),
  required(names) {
    const missing = (value: Record<string, unknown>) =>
      names.filter((name) => !Object.hasOwn(value, name));
    return {
      holds(value, work) {
        if (!isObject(value)) return true;
        return (
          work.spend(names.length * FIELD_COST) && names.every((name) => Object.hasOwn(value, name))
        );
      },
      wants: (value) => `must have ${list(missing(value as Record<string, unknown>))}`,
    };
  },
};

const TESTED = Object.keys(TESTS) as (keyof DocumentSchema)[];
const testFor = <K extends keyof DocumentSchema>(
  keyword: K,
  schema: Required<DocumentSchema>,
  work: Work,
) => TESTS[keyword]?.(schema[keyword], work);

const FIELD_COST = 10;
const VALUE_COST = 5;
const TEST_COST = 3;

const prepare: (schema: DocumentSchema, work: Work) => Compiled<Rule> = (schema, work) =>
  Result.gen(function* () {
    yield* work.charge(NODE_COST);
    const tests: Test[] = [];
    for (const keyword of TESTED)
      if (Object.hasOwn(schema, keyword)) {
        const made = testFor(keyword, schema as Required<DocumentSchema>, work);
        if (made) tests.push(Result.isResult(made) ? yield* made : made);
      }
    const { items, properties = {}, additionalProperties = true } = schema;
    const fields = new Map<string, Rule>();
    const ofItems = items ? yield* prepare(items, work) : null;
    for (const [name, property] of Object.entries(properties))
      fields.set(name, yield* prepare(property, work));
    return {
      tests,
      items: ofItems,
      properties: fields,
      others:
        typeof additionalProperties === "object"
          ? yield* prepare(additionalProperties, work)
          : additionalProperties,
    };
  });

/** Where a value is in the document. Written out only when something is reported there. */
type Place = { parent: Place; key: string | number } | null;

function nameOf(place: Place): string {
  if (!place) return "";
  const parent = nameOf(place.parent);
  if (typeof place.key === "number") return `${parent}[${place.key}]`;
  return `${parent}${parent && "."}${place.key.slice(0, 100)}`;
}

/**
 * Whether the value fits. With `problems` it goes on after the first one, until there are enough;
 * without, nobody wants to know what is wrong.
 */
function check(
  rule: Rule,
  value: unknown,
  work: Work,
  place: Place,
  problems: string[] | null,
): boolean {
  if (!work.spend(VALUE_COST + rule.tests.length * TEST_COST)) return false;
  let fits = true;
  /** Returns whether to stop here. */
  const fail = (where: Place, wants: string) => {
    fits = false;
    problems?.push(`${nameOf(where).slice(0, 300) || "The document"} ${wants}.`);
    return isDone();
  };
  const isDone = () => work.left < 0 || (!fits && (!problems || problems.length >= MAX_PROBLEMS));

  for (const test of rule.tests) {
    if (test.holds(value, work)) continue;
    if (fail(place, problems ? test.wants(value) : "") || test.isFinal) return false;
  }
  if (Array.isArray(value)) {
    if (rule.items)
      for (let index = 0; index < value.length; index++) {
        const here = problems && { parent: place, key: index };
        if (!check(rule.items, value[index], work, here, problems)) fits = false;
        if (isDone()) return false;
      }
  } else if (isObject(value)) {
    // Most schemas name a few fields and allow others, however many there are.
    const keys = rule.others === true ? rule.properties.keys() : Object.keys(value);
    for (const key of keys) {
      if (!work.spend(FIELD_COST)) return false;
      if (!Object.hasOwn(value, key)) continue;
      const property = rule.properties.get(key) ?? rule.others;
      if (property === true) continue;
      if (property === false) fail(place, `must not have the field ${list([key])}`);
      else {
        const here = problems && { parent: place, key };
        if (!check(property, value[key], work, here, problems)) fits = false;
      }
      if (isDone()) return false;
    }
  }
  return fits;
}

/**
 * Checks documents against a schema that `schemaProblems` found fine. Returns sentences that name
 * fields and what the schema wants, never the value found.
 */
export function schemaValidator(
  schema: DocumentSchema,
): (data: unknown, work: Work) => Result.Result<string[], TooMuchWork> {
  let rule: Rule | undefined;
  return (data, work) =>
    Result.gen(function* () {
      rule ??= yield* Result.mapError(prepare(schema, work), (error) => {
        if (error._tag === "BadPattern") throw new Error(`the pattern ${error.says}`);
        return error;
      });
      const problems: string[] = [];
      check(rule, data, work, null, problems);
      return yield* work.done(problems);
    });
}

/** Whether the text has at least this many characters, where an emoji is one and not two. */
function hasCharacters(text: string, least: number, work: Work): boolean {
  if (text.length < least) return false;
  if (text.length >= least * 2) return true;
  if (!work.spend(text.length)) return false;
  let count = 0;
  for (const _ of text) count++;
  return count >= least;
}

function hasType(value: unknown, type: TypeName): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    case "integer":
      return Number.isInteger(value);
    default:
      return typeof value === type;
  }
}
