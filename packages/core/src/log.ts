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

/** Plain lines, as whoever runs the server has always read them. */
export const logs = Logger.layer([
  Logger.withConsoleError(
    Logger.make(({ message }) => (Array.isArray(message) ? message.join(" ") : String(message))),
  ),
]);
