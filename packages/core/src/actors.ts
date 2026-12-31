import { type AgentIdentity, type Identity, roleFrom, type Share } from "@agent-access/client";
import { Effect } from "effect";
import {
  type Actor,
  type AgentActor,
  type Attribution,
  type Role,
  SCOPES,
  type Scope,
  type UserActor,
} from "./contracts.ts";
import { refuse } from "./errors.ts";

const RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

export const atLeast = (role: Role | null, minimum: Role) =>
  role !== null && RANK[role] >= RANK[minimum];

export const asUser = (identity: Identity): UserActor => ({
  kind: "user",
  userId: identity.person.id,
  name: identity.person.name,
  identity,
});

export const asAgent = (identity: AgentIdentity): AgentActor => ({
  ...asUser(identity),
  kind: "agent",
  delegated: identity.kit !== undefined,
  clientId: identity.agent.id,
  clientName: identity.agent.name,
  scopes: SCOPES.filter((scope) => identity.scopes.includes(scope)),
  organization: identity.organization,
});

/**
 * What an actor may do with a site, by its shares. The one place that decides it. `everyone` never
 * counts here: it opens the published pages (see `http/open.ts`) and nothing of the project.
 */
export function roleIn({ shares }: { shares: Share[] }, actor: Actor): Role | null {
  if (actor.kind === "system") return "owner";
  if (actor.kind === "visitor") return null;
  const role = roleFrom(shares, actor.identity, { sharePublicly: false });
  // Agent Access knows one role more. Nothing here gives it.
  return role === "commenter" ? "viewer" : role;
}

/**
 * What gets stored beside anything an actor writes. `role` is the actor's role on the site: someone
 * signed in whom it is not shared with is a stranger, so what they write counts as a visitor's.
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

/** Agents need the scope as well as the role. People and the system are not scoped. */
export const requireScope = (actor: Actor, scope: Scope) =>
  actor.kind === "agent" && !actor.scopes.includes(scope)
    ? Effect.fail(
        refuse(
          "forbidden",
          `This connection does not have the "${scope}" permission. Ask the person to connect it again and allow that.`,
          { missingScope: scope },
        ),
      )
    : Effect.void;

/** For actions that change who can see a site or what it can reach. */
export const requirePerson = (actor: Actor, what: string, consoleUrl: string) =>
  actor.kind === "user"
    ? Effect.succeed(actor)
    : Effect.fail(
        refuse("forbidden", `Only a person can ${what}. Ask them to open ${consoleUrl}`, {
          consoleUrl,
        }),
      );
