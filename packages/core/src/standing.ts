/**
 * Acting for somebody later, without their request: a session on a site, or a link made for a shell.
 * What is stored says who, and what they may do then is asked again.
 */
import type { Identity } from "@agent-access/client";
import { Effect } from "effect";
import { isRecord, stored } from "./stored.ts";
import { later } from "./time.ts";
import type { PeopleService } from "./who.ts";

type Kept =
  | { id: string; signedOutAt: string | null }
  /** From an app that signs who its people are, and that nobody can ask later. */
  | { identity: Identity; until: string };

const isKept = (value: unknown): value is Kept => isRecord(value);

/** As long as such an app's own word is good for. */
const SNAPSHOT_MS = 60 * 60 * 1000;

export function keep(people: Pick<PeopleService, "kind">, identity: Identity, now: Date): string {
  const kept: Kept =
    people.kind === "host"
      ? { identity, until: later(now, SNAPSHOT_MS).toISOString() }
      : { id: identity.person.id, signedOutAt: identity.signedOutAt };
  return JSON.stringify(kept);
}

/** Null for somebody who was removed, or has signed out everywhere since. */
export const recall = Effect.fnUntraced(function* (people: PeopleService, text: string, now: Date) {
  const kept = stored(text, isKept);
  if ("identity" in kept) return kept.until > now.toISOString() ? kept.identity : null;
  const identity = yield* people.identity(kept.id);
  return (identity?.signedOutAt ?? "") <= (kept.signedOutAt ?? "") ? identity : null;
});
