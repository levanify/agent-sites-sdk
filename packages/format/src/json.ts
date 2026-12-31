import { Result } from "effect";

/**
 * The one place that reads JSON. Not the parser of Schema: it only says that the text is no JSON,
 * and whoever wrote a site.json has to hear where the mistake is.
 */
export const parseJson = (text: string): Result.Result<unknown, string> =>
  Result.try({
    try: (): unknown => JSON.parse(text),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });

/** JSON that we wrote, or that was checked before it was stored. Anything else is a bug. */
export const knownJson = (text: string): unknown =>
  Result.getOrThrowWith(
    parseJson(text),
    // Without the text, which can hold what somebody wrote.
    () => new Error("What was stored is not JSON."),
  );
