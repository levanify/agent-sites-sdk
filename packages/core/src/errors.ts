import { AccessError, type Outcome } from "@agent-access/client";
import { Effect, Schema } from "effect";

const fields = {
  /** Says what is wrong and what to do next; agents act on it. */
  message: Schema.String,
  /** Machine-readable extras, such as `{ currentVersion: 7 }` on a conflict. */
  details: Schema.Record(Schema.String, Schema.Unknown),
};

export class Invalid extends Schema.TaggedError<Invalid>()("Invalid", fields) {
  readonly code = "invalid";
  readonly status = 400;
}
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", fields) {
  readonly code = "unauthorized";
  readonly status = 401;
}
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", fields) {
  readonly code = "forbidden";
  readonly status = 403;
}
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", fields) {
  readonly code = "not_found";
  readonly status = 404;
}
export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", fields) {
  readonly code = "conflict";
  readonly status = 409;
}
/** Too large, and trying again later will not help. */
export class Limit extends Schema.TaggedError<Limit>()("Limit", fields) {
  readonly code = "limit";
  readonly status = 413;
}
/** Too often. `details.retryAfterSeconds` says how long to wait. */
export class TooMany extends Schema.TaggedError<TooMany>()("TooMany", fields) {
  readonly code = "too_many";
  readonly status = 429;
}
export class Upstream extends Schema.TaggedError<Upstream>()("Upstream", fields) {
  readonly code = "upstream";
  readonly status = 502;
}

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
type Kinds = { [Code in ErrorCode]: InstanceType<(typeof KINDS)[Code]> };

/** Every expected failure, with the HTTP status it is answered with. */
export type SiteError = Kinds[ErrorCode];

/** The error for a code, to fail with: `yield* refuse("not_found", "...")`. */
export const refuse = <Code extends ErrorCode>(
  code: Code,
  message: string,
  details: SiteError["details"] = {},
): Kinds[Code] => new KINDS[code]({ message, details }) as Kinds[Code];

export const isSiteError = (error: unknown): error is SiteError =>
  Object.values(KINDS).some((Kind) => error instanceof Kind);

/** Agent Access has expected failures of its own, with the same names. Null for what is a bug. */
export function expected(error: unknown): SiteError | null {
  if (isSiteError(error)) return error;
  if (!(error instanceof AccessError)) return null;
  const { code, message } = error;
  return refuse(Object.hasOwn(KINDS, code) ? (code as ErrorCode) : "forbidden", message);
}

/** Waits for a library that may refuse. Whatever else goes wrong in it is a defect. */
export const attempt = <A>(run: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
    Effect.catch((error) => {
      const known = expected(error);
      return known ? Effect.fail(known) : Effect.die(error);
    }),
  );

/** What Agent Access is told of an agent's call that ended with this error. */
export function outcomeOf(error: unknown, readOnly: boolean): Outcome {
  const known = expected(error);
  if (known && known.code !== "upstream") return "refused";
  // It can have failed after something was saved, and then nobody knows.
  return known || readOnly ? "failed" : "unconfirmed";
}
