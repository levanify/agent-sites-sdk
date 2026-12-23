export type FailureCode = "failed" | "usage" | "conflict" | "signed_out" | "invalid" | "mismatch";

/** What the shell sees. Scripts and agents can tell a conflict from other failures by it. */
export const EXIT: Record<FailureCode, number> = {
  failed: 1,
  invalid: 1,
  mismatch: 1,
  usage: 2,
  conflict: 3,
  signed_out: 4,
};

/** An expected failure. The message says what is wrong and what to do next. */
export class CliError extends Error {
  readonly code: FailureCode;
  readonly details: Record<string, unknown>;
  constructor(code: FailureCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export class UsageError extends CliError {
  constructor(message: string) {
    super("usage", message);
  }
}
