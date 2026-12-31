import { Result } from "effect";

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Null for text that is not JSON, or not an object. */
export function parseObject(text: string): Record<string, unknown> | null {
  const value = Result.getOrNull(Result.try((): unknown => JSON.parse(text)));
  return isObject(value) ? value : null;
}
