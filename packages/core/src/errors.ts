export type ErrorCode =
  | "invalid"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "limit"
  | "upstream";

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 409 | 413 | 502> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  limit: 413,
  upstream: 502,
};

/** Every expected failure. `message` says what is wrong and what to do next; agents act on it. */
export class SiteError extends Error {
  readonly status: (typeof STATUS)[ErrorCode];
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** Machine-readable extras, such as `{ currentVersion: 7 }` on a conflict. */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SiteError";
    this.status = STATUS[code];
  }
}
