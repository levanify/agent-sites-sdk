/** The time, from the clock that the program was started with. */
import { Clock, Effect } from "effect";

export const now = Effect.map(Clock.currentTimeMillis, (milliseconds) => new Date(milliseconds));

/** As it is stored: ISO 8601 in UTC, so that times compare as text. */
export const nowText = Effect.map(now, (date) => date.toISOString());

/** So many milliseconds after `date`, or before it. */
export const later = (date: Date, milliseconds: number) => new Date(date.getTime() + milliseconds);

/** What a text stands for. An invalid date when it is no time. */
export const dateOf = (text: string) => new Date(text);

export const latest = (one: Date, other: Date) =>
  new Date(Math.max(one.getTime(), other.getTime()));
