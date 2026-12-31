/** Who acts: a person, an agent for them, a visitor or the server. And the service that knows. */
import type {
  AgentIdentity,
  Role as Given,
  Identity,
  Item,
  Principal,
  Rules,
} from "@agent-access/client";
import type {
  Connecting,
  Done,
  PeopleShape,
  Respond,
  SharedItem,
} from "@agent-access/client/effect";
import type { Origin } from "@agent-sites/format";
import { Context, type Effect } from "effect";
import type { SiteError } from "./errors.ts";

/** Weakest first. */
export const ROLES = ["viewer", "editor", "owner"] as const;
export type Role = (typeof ROLES)[number];
/** What a person can allow an agent, in the order it is shown. Every list of permissions comes from here. */
export const SCOPES = ["read", "write", "publish"] as const;
export type Scope = (typeof SCOPES)[number];

/** Who somebody is comes from Agent Access. `identity` holds what lets them in, as it is right now. */
interface Person {
  userId: string;
  name: string;
  identity: Identity;
}
/** A person using the console or a site while signed in. */
export interface UserActor extends Person {
  kind: "user";
}
/** An agent a person allowed. It can never do more than that person. */
export interface AgentActor extends Person {
  kind: "agent";
  /** Its connection, and its name for people: "Claude Code", "Codex". */
  delegated?: boolean;
  clientId: string;
  clientName: string;
  scopes: Scope[];
  /** Where it works, and the only place it sees. Null: on what belongs to its person alone. */
  organization: string | null;
}
/** Someone who opened a site without signing in. The id is random and only valid on that site. */
export interface VisitorActor {
  kind: "visitor";
  visitorId: string;
}
/** The host itself: scheduled refreshes, imports. */
export type SystemActor = { kind: "system" } & (
  | { reason: "import" | "schedule" }
  | { reason: "source" /** Its name in site.json. */; source: string }
);
export type Actor = UserActor | AgentActor | VisitorActor | SystemActor;

/** Stored with every version, document and activity entry. */
export interface Attribution {
  origin: Origin;
  /** Stable id used by the `author` rule: `user:<id>`, `visitor:<id>`, `source:<name>`, `import`. */
  id: string;
  /** "Long", "Long via Codex", "Visitor", "Source weather". */
  label: string;
}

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

type Asked<A> = Effect.Effect<A, SiteError>;

export interface PeopleService extends Pick<PeopleShape, "kind" | "ask"> {
  /** Answers what belongs to signing in, and null to anything else. */
  handle(request: Request): Asked<Response | null>;
  who(request: Request): Asked<Identity | null>;
  agent(request: Request): Effect.Effect<AgentIdentity, SiteError | Respond>;
  identity(person: string): Asked<Identity | null>;
  roleOf(item: Item, identity: Identity | null): Asked<Given | null>;
  connecting(by: Identity): Asked<Connecting>;
  rules(organization: string): Asked<Rules>;
  /** Tells Agent Access what an agent did. */
  record(agent: AgentIdentity, done: Done): Effect.Effect<void>;
  /** The name of a person, group or organization, as people see it. */
  nameOf(principal: Principal): Asked<string | undefined>;
  /** Answers what the share dialog asks. */
  sharing(request: Request, by: Identity, item: SharedItem<SiteError>): Asked<Response>;
}

/** Who somebody is, from Agent Access. What they may do here is decided in `actors.ts`. */
export class People extends Context.Service<People, PeopleService>()("@agent-sites/core/People") {}
