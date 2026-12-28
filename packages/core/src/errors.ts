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
export const isErrorCode = (code: string): code is ErrorCode => Object.hasOwn(STATUS, code);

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
