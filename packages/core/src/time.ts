/** The time, from the clock that the program was started with. */
import { Clock, Effect } from "effect";

export const now = Effect.map(Clock.currentTimeMillis, (milliseconds) => new Date(milliseconds));

/** As it is stored: ISO 8601 in UTC, so that times compare as text. */
export const nowText = Effect.map(now, (date) => date.toISOString());
