/** Who somebody is. What they may do here is decided in `sites/access.ts`. */
import {
  answerSharing,
  type People as Client,
  type Identity,
  type Principal,
  type Share,
  type SharedItem,
} from "@agent-access/client";
import { Context, Effect, Layer } from "effect";
import { attempt, type SiteError } from "./errors.ts";

type Asked<Method> = Method extends (...input: infer Input) => Promise<infer Answer>
  ? (...input: Input) => Effect.Effect<Answer, SiteError>
  : never;
type AskedOf<Name extends keyof Client> = { readonly [Each in Name]: Asked<Client[Each]> };

/** An item as the share dialog sees it, with what this project does when somebody uses the dialog. */
export interface Shareable extends Omit<SharedItem, "list" | "put" | "remove"> {
  list: Effect.Effect<Share[]>;
  put(share: Share): Effect.Effect<void, SiteError>;
  remove(principal: Principal): Effect.Effect<void, SiteError>;
}

export interface PeopleService
  extends Pick<Client, "kind" | "ask" | "record">,
    AskedOf<"handle" | "who" | "agent" | "identity" | "roleOf" | "connecting" | "rules"> {
  /** The name of a person, group or organization, as people see it. */
  nameOf(principal: Principal): Effect.Effect<string | undefined, SiteError>;
  /** Answers what the share dialog asks. */
  sharing(request: Request, by: Identity, item: Shareable): Effect.Effect<Response, SiteError>;
  /** When everything that was recorded has been sent or given up. */
  readonly recorded: Effect.Effect<void>;
}

export class People extends Context.Service<People, PeopleService>()("@agent-sites/core/People") {
  static readonly from = (people: Client) =>
    Layer.succeed(
      People,
      People.of({
        kind: people.kind,
        ask: (request) => people.ask(request),
        record: (agent, done) => people.record(agent, done),
        handle: (request) => attempt(() => people.handle(request)),
        who: (request) => attempt(() => people.who(request)),
        agent: (request) => attempt(() => people.agent(request)),
        identity: (person) => attempt(() => people.identity(person)),
        roleOf: (item, identity) => attempt(() => people.roleOf(item, identity)),
        connecting: (by) => attempt(() => people.connecting(by)),
        rules: (organization) => attempt(() => people.rules(organization)),
        nameOf: (principal) =>
          Effect.map(
            attempt(() => people.call("describe", { principals: [principal] })),
            ([listed]) => listed?.name,
          ),
        sharing: Effect.fn("People.sharing")(function* (request, by, item) {
          const run = Effect.runPromiseWith(yield* Effect.context<never>());
          return yield* attempt(() =>
            answerSharing(people, request, by, {
              ...item,
              list: () => run(item.list),
              put: (share) => run(item.put(share)),
              remove: (principal) => run(item.remove(principal)),
            }),
          );
        }),
        recorded: Effect.promise(() => people.recorded()),
      }),
    );
}
