import type { Actor, Attribution, Role, Scope, Visibility } from "./contracts.ts";
import { SiteError } from "./errors.ts";

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export const atLeast = (role: Role | null, minimum: Role) =>
  role !== null && RANK[role] >= RANK[minimum];

export const strongest = (roles: Role[]): Role | null =>
  roles.reduce<Role | null>((best, role) => (atLeast(best, role) ? best : role), null);

/** Every name under which a site can be shared with this person or agent. */
export const principalsOf = (actor: Actor): string[] =>
  actor.kind === "user" || actor.kind === "agent"
    ? (actor.identity?.principals ?? [actor.userId])
    : [];

/** The organizations whose sites this person looks after. An agent looks after none. */
export const administeredBy = (actor: Actor): string[] =>
  actor.kind === "user"
    ? (actor.identity?.organizations ?? [])
        .filter(({ role }) => role === "admin")
        .map(({ id }) => id)
    : [];

/**
 * What gets stored beside anything an actor writes. `role` is the actor's role on the site: someone
 * signed in who was never added to it is a stranger, so what they write counts as a visitor's.
 */
export function attribute(actor: Actor, role: Role | null): Attribution {
  switch (actor.kind) {
    case "user":
      return {
        origin: role ? "member" : "visitor",
        id: `user:${actor.userId}`,
        label: actor.name,
      };
    case "agent":
      return {
        origin: role ? "agent" : "visitor",
        id: `user:${actor.userId}`,
        label: `${actor.name} via ${actor.clientName}`,
      };
    case "visitor":
      return { origin: "visitor", id: `visitor:${actor.visitorId}`, label: "Visitor" };
    case "system":
      if (actor.reason === "source")
        return {
          origin: "source",
          id: `source:${actor.source}`,
          label: `Source ${actor.source}`,
        };
      return {
        origin: "import",
        id: "import",
        label: actor.reason === "import" ? "Import" : "Schedule",
      };
  }
}

/** Whom the setting alone lets in, without being added. `belongsHere`: a member of this server. */
export const isOpenTo = (visibility: Visibility, belongsHere: boolean) =>
  visibility === "public" || (visibility === "organization" && belongsHere);

/** Agents need the scope as well as the role. People and the system are not scoped. */
export function requireScope(actor: Actor, scope: Scope): void {
  if (actor.kind === "agent" && !actor.scopes.includes(scope))
    throw new SiteError(
      "forbidden",
      `This connection does not have the "${scope}" permission. Ask the person to reconnect and allow it.`,
      { missingScope: scope },
    );
}

/** For what only members of this server may do. Agents of a guest are guests too. */
export function requireMember(actor: Actor, what: string): void {
  if ((actor.kind === "user" || actor.kind === "agent") && actor.guest)
    throw new SiteError(
      "forbidden",
      actor.identity
        ? `Only members of an organization can ${what}. ${actor.kind === "user" ? "Create one or join one" : `Ask ${actor.name} to create one or join one`} in Agent Access, then try again.`
        : `Guests of this server cannot ${what}. Ask the server's owner to make ${actor.kind === "user" ? "you" : actor.name} a member.`,
    );
}

/** For actions that change who can see a site or what it can reach. */
export function requirePerson(
  actor: Actor,
  what: string,
  consoleUrl: string,
): asserts actor is Extract<Actor, { kind: "user" }> {
  if (actor.kind !== "user")
    throw new SiteError("forbidden", `Only a person can ${what}. Ask them to open ${consoleUrl}`, {
      consoleUrl,
    });
}
