/** What the server says to whoever runs it. */
import { Cause, Effect, Exit, Logger } from "effect";

/**
 * A failure that nobody outside hears of. Only the name of the error is said: the message of a
 * database error can quote document contents.
 */
export const logDefect = (what: string, cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return Effect.logError(`${what}: ${error instanceof Error ? error.name : typeof error}`);
};

/** One piece of work whose failure must not stop the others: it is logged, and `otherwise` counts. */
export const contained = <A, B, E, R>(
  what: string,
  work: Effect.Effect<A, E, R>,
  otherwise: B,
): Effect.Effect<A | B, never, R> =>
  Effect.flatMap(
    Effect.exit(work),
    (exit): Effect.Effect<A | B> =>
      Exit.isSuccess(exit)
        ? Effect.succeed(exit.value)
        : Effect.as(logDefect(what, exit.cause), otherwise),
  );

/** Where it went wrong. Never the error itself: drivers hang the values of a row on theirs. */
const stacks = (cause: Cause.Cause<unknown>) =>
  cause.reasons.flatMap((reason) => {
    if (Cause.isInterruptReason(reason)) return [];
    const error = Cause.isFailReason(reason) ? reason.error : reason.defect;
    return [error instanceof Error ? error.stack : typeof error];
  });

/** Plain lines, as whoever runs the server has always read them. */
export const logs = Logger.layer([
  Logger.withConsoleError(
    Logger.make(({ message, cause }) =>
      [...(Array.isArray(message) ? message : [message]), ...stacks(cause)].join(" "),
    ),
  ),
]);
