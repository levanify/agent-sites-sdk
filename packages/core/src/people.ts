/** Asks Agent Access who somebody is. */
import { type AccessFailure, answerSharing, People as Known } from "@agent-access/client/effect";
import { Effect, Layer } from "effect";
import { isErrorCode, refuse, type SiteError } from "./errors.ts";
import { People } from "./who.ts";

/** With the codes that this project has. Agent Access knows some more. */
const told = <A, E, R>(asked: Effect.Effect<A, E | AccessFailure, R>) =>
  Effect.catchTags(asked as Effect.Effect<A, AccessFailure, R>, {
    AccessRefused: ({ code, message }) =>
      Effect.fail(refuse(isErrorCode(code) ? code : "forbidden", message)),
    AccessUnreachable: ({ message }) => Effect.fail(refuse("upstream", message)),
  }) as Effect.Effect<A, Exclude<E, AccessFailure> | SiteError, R>;

export const peopleLayer = Layer.effect(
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
