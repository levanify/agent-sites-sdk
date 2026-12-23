/**
 * What `schema` in site.json may say: a closed part of JSON Schema. Schemas are written by one person
 * and run by a server many share, so nothing here can grow beyond what is written out: no
 * references, patterns that run in linear time, and a budget over everything.
 */
import { compilePattern, type Pattern } from "./pattern.ts";
import { TooMuchWork, Work } from "./work.ts";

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
/** For reading all patterns of one schema, which every write does again. */
const PATTERN_WORK = 100_000;

const FORMATS = new Map<string, Pattern>(
  Object.entries({
    date: String.raw`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$`,
    "date-time": String.raw`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?([Zz]|[+\-]([01]\d|2[0-3]):[0-5]\d)$`,
    email: String.raw`^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$`,
    uri: String.raw`^[A-Za-z][A-Za-z0-9+.\-]*:[^\s]+$`,
    uuid: "^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$",
  }).map(([name, source]) => [name, compilePattern(source, new Work(PATTERN_WORK))]),
);

export interface SchemaProblem {
  path: (string | number)[];
  message: string;
}

type Report = (message: string, ...path: (string | number)[]) => void;
type Nested = (schema: unknown, ...path: (string | number)[]) => void;
type Check = (value: unknown, report: Report, nested: Nested, work: Work) => void;

const isObject = (value: unknown): value is Record<string, unknown> =>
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
      try {
        compilePattern(value, work);
      } catch (error) {
        const isWork = error instanceof TooMuchWork;
        report(
          isWork
            ? "the patterns of this schema are too much together. Use fewer or shorter ones"
            : `the pattern ${(error as Error).message}`,
        );
      }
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

/** What keeps a schema from being used. Empty when it is fine. */
export function schemaProblems(schema: unknown): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  const work = new Work(PATTERN_WORK);
  const visit = (value: unknown, path: (string | number)[], depth: number) => {
    if (problems.length >= MAX_PROBLEMS) return;
    if (depth > MAX_DEPTH) {
      problems.push({ path, message: `schemas nest at most ${MAX_DEPTH} deep` });
      return;
    }
    if (!isObject(value)) {
      problems.push({ path, message: "must be a schema: an object with keywords such as type" });
      return;
    }
    for (const [keyword, content] of Object.entries(value)) {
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
    return [{ path: [], message: `a schema has at most ${MAX_CHARACTERS} characters as JSON` }];
  visit(schema, [], 1);
  return problems.slice(0, MAX_PROBLEMS);
}

function fits(schema: unknown): boolean {
  try {
    return (JSON.stringify(schema) ?? "").length <= MAX_CHARACTERS;
  } catch {
    return false; // Nested so deep that it cannot even be written.
  }
}

/**
 * Checks documents against a schema that `schemaProblems` found fine. Returns sentences that name
 * fields and what the schema wants, never the value found. Throws TooMuchWork.
 */
export function schemaValidator(schema: DocumentSchema): (data: unknown, work: Work) => string[] {
  const patterns = new Map<string, Pattern>();
  const matches = (source: string, text: string, work: Work) => {
    const pattern = patterns.get(source) ?? compilePattern(source, work);
    patterns.set(source, pattern);
    return pattern(text, work);
  };

  function check(rule: DocumentSchema, value: unknown, path: string, work: Work, out: string[]) {
    if (out.length >= MAX_PROBLEMS) return;
    const report = (message: string) =>
      out.push(`${path ? path.slice(0, 200) : "The document"} ${message}.`);
    work.spend(1 + (rule.enum?.length ?? 0) + (rule.required?.length ?? 0));

    if (rule.type !== undefined) {
      const types = Array.isArray(rule.type) ? rule.type : [rule.type];
      if (!types.some((type) => hasType(value, type)))
        return report(`must be of type ${types.join(" or ")}`);
    }
    if (rule.enum && !rule.enum.some((one) => one === value))
      report(
        `must be one of ${rule.enum
          .map((one) => JSON.stringify(one))
          .join(", ")
          .slice(0, 200)}`,
      );
    if (rule.const !== undefined && rule.const !== value)
      report(`must be ${JSON.stringify(rule.const).slice(0, 200)}`);
    if (rule.anyOf) {
      const fitsOne = rule.anyOf.some((option) => {
        const problems: string[] = [];
        check(option, value, path, work, problems);
        return problems.length === 0;
      });
      if (!fitsOne) report('fits none of the schemas in "anyOf"');
    }

    if (typeof value === "string") checkString(rule, value, work, report);
    else if (typeof value === "number") checkNumber(rule, value, report);
    else if (Array.isArray(value)) {
      if (rule.minItems !== undefined && value.length < rule.minItems)
        report(`must have at least ${rule.minItems} items`);
      if (rule.maxItems !== undefined && value.length > rule.maxItems)
        report(`must have at most ${rule.maxItems} items`);
      if (rule.items)
        for (const [index, item] of value.entries())
          check(rule.items, item, `${path}[${index}]`, work, out);
    } else if (isObject(value)) {
      for (const name of rule.required ?? [])
        if (!Object.hasOwn(value, name)) report(`must have the field ${JSON.stringify(name)}`);
      const { properties = {}, additionalProperties = true } = rule;
      for (const [name, item] of Object.entries(value)) {
        work.spend(1);
        const property = Object.hasOwn(properties, name) ? properties[name] : additionalProperties;
        if (property === false)
          report(`must not have the field ${JSON.stringify(name.slice(0, 100))}`);
        else if (typeof property === "object")
          check(property, item, path ? `${path}.${name}` : name, work, out);
      }
    }
  }

  function checkString(
    rule: DocumentSchema,
    value: string,
    work: Work,
    report: (message: string) => void,
  ) {
    const { minLength, maxLength, pattern, format } = rule;
    if (minLength !== undefined && !hasCharacters(value, minLength, work))
      report(`must have at least ${minLength} characters`);
    if (maxLength !== undefined && hasCharacters(value, maxLength + 1, work))
      return report(`must have at most ${maxLength} characters`);
    if (pattern !== undefined && !matches(pattern, value, work))
      report(`must match the pattern ${pattern.slice(0, 200)}`);
    if (format !== undefined && !FORMATS.get(format)?.(value, work))
      report(`must have the format ${format}`);
  }

  return (data, work) => {
    const out: string[] = [];
    check(schema, data, "", work, out);
    return out.slice(0, MAX_PROBLEMS);
  };
}

/** Whether the text has at least this many characters, where an emoji is one and not two. */
function hasCharacters(text: string, least: number, work: Work): boolean {
  if (text.length < least) return false;
  if (text.length >= least * 2) return true;
  work.spend(text.length);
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

function checkNumber(rule: DocumentSchema, value: number, report: (message: string) => void) {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = rule;
  if (minimum !== undefined && value < minimum) report(`must be at least ${minimum}`);
  if (maximum !== undefined && value > maximum) report(`must be at most ${maximum}`);
  if (exclusiveMinimum !== undefined && value <= exclusiveMinimum)
    report(`must be more than ${exclusiveMinimum}`);
  if (exclusiveMaximum !== undefined && value >= exclusiveMaximum)
    report(`must be less than ${exclusiveMaximum}`);
  if (multipleOf !== undefined) {
    // 0.3 / 0.1 is not a whole number to a computer, but near enough.
    const times = value / multipleOf;
    if (Math.abs(times - Math.round(times)) > 1e-9 * Math.max(1, Math.abs(times)))
      report(`must be a multiple of ${multipleOf}`);
  }
}
