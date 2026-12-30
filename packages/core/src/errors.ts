import { AccessError, type Outcome } from "@agent-access/client";

/** Every kind of expected failure, with the HTTP status it is answered with. */
const STATUS = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  /** Too large, and trying again later will not help. */
  limit: 413,
  /** Too often. `details.retryAfterSeconds` says how long to wait. */
  too_many: 429,
  upstream: 502,
} as const;

export type ErrorCode = keyof typeof STATUS;

/** Every expected failure. `message` says what is wrong and what to do next; agents act on it. */
export class SiteError extends Error {
  readonly code: ErrorCode;
  /** Machine-readable extras, such as `{ currentVersion: 7 }` on a conflict. */
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "SiteError";
    this.code = code;
    this.details = details;
  }

  get status() {
    return STATUS[this.code];
  }
}

/** Agent Access has expected failures of its own, with the same names. Null for what is a bug. */
export function expected(error: unknown): SiteError | null {
  if (error instanceof SiteError) return error;
  if (!(error instanceof AccessError)) return null;
  const { code, message } = error;
  return new SiteError(Object.hasOwn(STATUS, code) ? (code as ErrorCode) : "forbidden", message);
}

/** What Agent Access is told of an agent's call that ended with this error. */
export function outcomeOf(error: unknown, readOnly: boolean): Outcome {
  const known = expected(error);
  if (known && known.code !== "upstream") return "refused";
  // It can have failed after something was saved, and then nobody knows.
  return known || readOnly ? "failed" : "unconfirmed";
}
