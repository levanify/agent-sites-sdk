/**
 * How documents become rows of `document_fields`. A value is stored as text whose byte order is the
 * order `Query` promises, so SQLite and Postgres compare it alike.
 *
 * Indexed: the first LIMITS.indexedFields top-level fields that hold a string, number or boolean and
 * have a name of at most FIELD_NAME_LENGTH. Null, missing, nested and later fields have no row, and
 * a query treats them all as null.
 */
import { LIMITS } from "@agent-sites/format";
import { Effect, Result } from "effect";
import type { Scalar } from "../contracts.ts";
import { refuse, type SiteError } from "../errors.ts";
import { hashBytes } from "../ids.ts";

export const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Longer names would not fit in a Postgres index entry together with the value. */
export const FIELD_NAME_LENGTH = 200;

export const NULL_KEY = "0";
/** One character for the type, then the text. What follows in `exactKey` is not for sorting. */
export const SORT_KEY_LENGTH = 1 + LIMITS.indexedStringLength;

/** Postgres cannot store NUL, and half a surrogate pair has no UTF-8 form. */
export const isStorableText = (text: string) => !text.includes("\0") && !/\p{Cs}/u.test(text);

export const isScalar = (value: unknown): value is Scalar =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

/** Sorts null, false, true, numbers, then strings by their first characters. */
export function sortKey(value: Scalar): string {
  if (value === null) return NULL_KEY;
  if (typeof value === "boolean") return value ? "2" : "1";
  if (typeof value === "number") return `3${numberKey(value)}`;
  return `4${prefix(value)}`;
}

/** The sort key, plus a hash of the whole string when the key holds only its beginning. */
export function exactKey(value: Scalar): Effect.Effect<string> {
  const key = sortKey(value);
  return typeof value === "string" && key.length <= value.length
    ? Effect.map(hashBytes(new TextEncoder().encode(value)), (hash) => key + hash)
    : Effect.succeed(key);
}

/** Whole characters only. No character takes more than two units, so the first slice is enough. */
const prefix = (text: string) =>
  Array.from(text.slice(0, 2 * LIMITS.indexedStringLength))
    .slice(0, LIMITS.indexedStringLength)
    .join("");

/**
 * The bits of a double sort like the number once negatives are inverted and the rest have the sign
 * bit set, which also makes -0 equal to 0.
 */
function numberKey(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const ordered = value < 0 ? ~bits : bits | (1n << 63n);
  return BigInt.asUintN(64, ordered).toString(16).padStart(16, "0");
}

export function indexedFields(
  data: Record<string, unknown>,
): Effect.Effect<{ field: string; key: string }[]> {
  const fields: [string, Scalar][] = [];
  for (const field of Object.keys(data)) {
    const value = data[field];
    if (value === null || !isScalar(value) || field.length > FIELD_NAME_LENGTH) continue;
    fields.push([field, value]);
    if (fields.length === LIMITS.indexedFields) break;
  }
  return Effect.forEach(
    fields,
    ([field, value]) => Effect.map(exactKey(value), (key) => ({ field, key })),
    { concurrency: 1 },
  );
}

/** Deep enough for real data, shallow enough that no recursive reader of it runs out of stack. */
const MAX_DEPTH = 64;

/** Checks that `data` is a plain JSON object that fits and can be stored. Returns it as text. */
export function toJson(sent: unknown, where: string): Result.Result<string, SiteError> {
  if (!isPlainObject(sent))
    return Result.fail(refuse("invalid", `${where}: "data" must be a JSON object.`));
  // Left out, because a page that copies a stranger's document would get another prototype from it.
  const { ["__proto__"]: _, ...data } = sent;
  const problem = problemOf(data, 0);
  return problem ? Result.fail(refuse("invalid", `${where}: ${problem}`)) : toText(data, where);
}

/**
 * The text of data whose parts were checked before. `isHidden`: it holds fields the writer may not
 * read, so its size is not told.
 */
export function toText(
  data: Record<string, unknown>,
  where: string,
  isHidden = false,
): Result.Result<string, SiteError> {
  const json = JSON.stringify(data);
  const bytes = new TextEncoder().encode(json).length;
  if (bytes <= LIMITS.documentBytes) return Result.succeed(json);
  return Result.fail(
    isHidden
      ? refuse("limit", `${where}: the document would become too large. Send less.`, {
          limit: LIMITS.documentBytes,
        })
      : refuse(
          "limit",
          `${where}: the document is ${bytes} bytes as JSON and the limit is ${LIMITS.documentBytes}. Split it into several documents, or store large content as a site file.`,
          { bytes, limit: LIMITS.documentBytes },
        ),
  );
}

/** Why a value cannot be stored, or null when it can. */
function problemOf(value: unknown, depth: number): string | null {
  if (depth > MAX_DEPTH) return `nested more than ${MAX_DEPTH} levels deep.`;
  if (typeof value === "string") return problemOfText(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const problem = problemOf(item, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const problem = problemOfText(key) ?? problemOf(item, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  return isScalar(value)
    ? null
    : `only JSON values can be stored, not ${typeof value === "number" ? value : typeof value}.`;
}

const problemOfText = (text: string) =>
  isStorableText(text)
    ? null
    : "text must not contain NUL (\\u0000) or half of a surrogate pair. Remove those characters.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}
