import { refusal } from "@agent-kit/product/effect";
import { Schema } from "effect";

const fields = {
  /** Machine-readable extras, such as `{ currentVersion: 7 }` on a conflict. */
  details: Schema.Record(Schema.String, Schema.Unknown),
};

// `message` says what is wrong and what to do next; agents act on it.
export class Invalid extends refusal<Invalid>()("Invalid", {
  ...{ status: 400, code: "invalid", fields },
}) {}
export class Unauthorized extends refusal<Unauthorized>()("Unauthorized", {
  ...{ status: 401, code: "unauthorized", fields },
}) {}
export class Forbidden extends refusal<Forbidden>()("Forbidden", {
  ...{ status: 403, code: "forbidden", fields },
}) {}
export class NotFound extends refusal<NotFound>()("NotFound", {
  ...{ status: 404, code: "not_found", fields },
}) {}
export class Conflict extends refusal<Conflict>()("Conflict", {
  ...{ status: 409, code: "conflict", fields },
}) {}
/** Too large, and trying again later will not help. */
export class Limit extends refusal<Limit>()("Limit", {
  ...{ status: 413, code: "limit", fields },
}) {}
/** Too often. `details.retryAfterSeconds` says how long to wait. */
export class TooMany extends refusal<TooMany>()("TooMany", {
  ...{ status: 429, code: "too_many", fields },
}) {}
export class Upstream extends refusal<Upstream>()("Upstream", {
  ...{ status: 502, code: "upstream", fields },
}) {}

const KINDS = {
  invalid: Invalid,
  unauthorized: Unauthorized,
  forbidden: Forbidden,
  not_found: NotFound,
  conflict: Conflict,
  limit: Limit,
  too_many: TooMany,
  upstream: Upstream,
} as const;

export type ErrorCode = keyof typeof KINDS;
type Kinds = {
  [Code in ErrorCode]: InstanceType<(typeof KINDS)[Code]> & { readonly code: Code };
};

/** Every expected failure, with the HTTP status it is answered with. */
export type SiteError = Kinds[ErrorCode];

/** For an action: any service may fail with any of them. */
export const SITE_ERRORS = [
  ...([Invalid, Unauthorized, Forbidden, NotFound] as const),
  ...([Conflict, Limit, TooMany, Upstream] as const),
] as const;

/** The error for a code, to fail with: `yield* refuse("not_found", "...")`. */
export const refuse = <Code extends ErrorCode>(
  code: Code,
  message: string,
  details: SiteError["details"] = {},
): Kinds[Code] => new KINDS[code]({ message, details }) as Kinds[Code];

export const isErrorCode = (code: string): code is ErrorCode => Object.hasOwn(KINDS, code);

export const isSiteError = (error: unknown): error is SiteError =>
  Object.values(KINDS).some((Kind) => error instanceof Kind);
