/** Who somebody is, from Agent Access. What they may do here is decided in `sites/access.ts`. */
import type { Identity, Item, Principal, Role, Rules } from "@agent-access/client";
import {
  type AccessFailure,
  type AgentIdentity,
  answerSharing,
  type Connecting,
  type Done,
  People as Known,
  type PeopleShape,
  type Respond,
  type SharedItem,
} from "@agent-access/client/effect";
import { Context, Effect, Layer } from "effect";
import { isErrorCode, refuse, type SiteError } from "./errors.ts";

type Asked<A> = Effect.Effect<A, SiteError>;

export interface PeopleService extends Pick<PeopleShape, "kind" | "ask" | "handle"> {
  who(request: Request): Asked<Identity | null>;
  agent(request: Request): Effect.Effect<AgentIdentity, SiteError | Respond>;
  identity(person: string): Asked<Identity | null>;
  roleOf(item: Item, identity: Identity | null): Asked<Role | null>;
  connecting(by: Identity): Asked<Connecting>;
  rules(organization: string): Asked<Rules>;
  /** Tells Agent Access what an agent did. */
  record(agent: AgentIdentity, done: Done): Effect.Effect<void>;
  /** The name of a person, group or organization, as people see it. */
  nameOf(principal: Principal): Asked<string | undefined>;
  /** Answers what the share dialog asks. */
  sharing(request: Request, by: Identity, item: SharedItem<SiteError>): Asked<Response>;
}

/** With the codes that this project has. Agent Access knows some more. */
const told = <A, E, R>(asked: Effect.Effect<A, E | AccessFailure, R>) =>
  Effect.catchTags(asked as Effect.Effect<A, AccessFailure, R>, {
    AccessRefused: ({ code, message }) =>
      Effect.fail(refuse(isErrorCode(code) ? code : "forbidden", message)),
    AccessUnreachable: ({ message }) => Effect.fail(refuse("upstream", message)),
  }) as Effect.Effect<A, Exclude<E, AccessFailure> | SiteError, R>;

export class People extends Context.Service<People, PeopleService>()("@agent-sites/core/People") {
  static readonly layer = Layer.effect(
    People,
    Effect.map(Known, (known) =>
      People.of({
        kind: known.kind,
        ask: known.ask,
        handle: known.handle,
        who: (request) => told(known.who(request)),
        agent: (request) => told(known.agent(request)),
        identity: (person) => told(known.identity(person)),
        roleOf: (item, identity) => told(known.roleOf(item, identity)),
        connecting: (by) => told(known.connecting(by)),
        rules: (organization) => told(known.rules(organization)),
        record: known.record,
        nameOf: (principal) =>
          told(known.call("describe", { principals: [principal] })).pipe(
            Effect.map(([listed]) => listed?.name),
          ),
        sharing: (request, by, item) => told(answerSharing(known, request, by, item)),
      }),
    ),
  );
}
