/**
 * Acting for somebody later, without their request: a session on a site, or a link made for a shell.
 * What is stored says who, and what they may do then is asked again.
 */
import type { Identity, People } from "@agent-access/client";

type Kept =
  | { id: string; signedOutAt: string | null }
  /** From an app that signs who its people are, and that nobody can ask later. */
  | { identity: Identity; until: string };

/** As long as such an app's own word is good for. */
const SNAPSHOT_MS = 60 * 60 * 1000;

export function keep(people: People, identity: Identity, now: Date): string {
  const kept: Kept =
    people.kind === "host"
      ? { identity, until: new Date(now.getTime() + SNAPSHOT_MS).toISOString() }
      : { id: identity.person.id, signedOutAt: identity.signedOutAt };
  return JSON.stringify(kept);
}

/** Null for somebody who was removed, or has signed out everywhere since. */
export async function recall(people: People, text: string, now: Date): Promise<Identity | null> {
  const kept = JSON.parse(text) as Kept;
  if ("identity" in kept) return kept.until > now.toISOString() ? kept.identity : null;
  const identity = await people.identity(kept.id);
  return (identity?.signedOutAt ?? "") <= (kept.signedOutAt ?? "") ? identity : null;
}
