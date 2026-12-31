/**
 * JSON in our own tables. We wrote it, so only what the rest relies on is looked at, and anything else
 * is a bug.
 */
import { knownJson } from "@agent-sites/format";
import type { DocumentData, FileTree } from "./contracts.ts";
import type { Attribution } from "./who.ts";

export function stored<A>(text: string, holds: (value: unknown) => value is A): A {
  const value = knownJson(text);
  if (holds(value)) return value;
  // Without the text, which can hold what somebody wrote.
  throw new Error("A row of the database does not have the form that this server gives it.");
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAttribution = (value: unknown): value is Attribution =>
  isRecord(value) &&
  [value.origin, value.id, value.label].every((part) => typeof part === "string");
const isTree = (value: unknown): value is FileTree => isRecord(value);

export const storedBy = (text: string): Attribution => stored(text, isAttribution);
export const storedData = (text: string): DocumentData => stored(text, isRecord);
export const storedFiles = (text: string): FileTree => stored(text, isTree);
