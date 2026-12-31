/** What the server says to whoever runs it. */
import { Cause, Effect, Logger } from "effect";

/**
 * A failure that nobody outside hears of. Only the name of the error is said: the message of a
 * database error can quote document contents.
 */
export const logDefect = (what: string, cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return Effect.logError(`${what}: ${error instanceof Error ? error.name : typeof error}`);
};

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
