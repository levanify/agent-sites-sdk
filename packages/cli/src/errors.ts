import { Schema } from "effect";

/** What the shell sees. Scripts and agents can tell a conflict from other failures by it. */
export const EXIT = {
  failed: 1,
  invalid: 1,
  mismatch: 1,
  usage: 2,
  conflict: 3,
  signed_out: 4,
} as const;
export type FailureCode = keyof typeof EXIT;

/** An expected failure. The message says what is wrong and what to do next. */
export class CliError extends Schema.TaggedError<CliError, { readonly brand: unique symbol }>()(
  "CliError",
  {
    code: Schema.Literals(["failed", "usage", "conflict", "signed_out", "invalid", "mismatch"]),
    message: Schema.String,
    details: Schema.Record(Schema.String, Schema.Unknown),
  },
) {}

export const failure = (
  code: FailureCode,
  message: string,
  details: Record<string, unknown> = {},
): CliError => new CliError({ code, message, details });
export const failed = (message: string) => failure("failed", message);
export const usage = (message: string) => failure("usage", message);
