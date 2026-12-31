/** Asks Agent Access who somebody is. */
import {
  type AccessFailure,
  type AccessRefused,
  type AccessUnreachable,
  answerSharing,
  People as Known,
} from "@agent-access/client/effect";
import { Effect, Layer } from "effect";
import { isErrorCode, isSiteError, refuse } from "./errors.ts";
import { People } from "./who.ts";

/** With the codes that this project has. Agent Access knows some more. */
const inOurWords = {
  AccessRefused: ({ code, message }: AccessRefused) =>
    Effect.fail(refuse(isErrorCode(code) ? code : "forbidden", message)),
  AccessUnreachable: ({ message }: AccessUnreachable) => Effect.fail(refuse("upstream", message)),
};
const told = <A, R>(asked: Effect.Effect<A, AccessFailure, R>) =>
  Effect.catchTags(asked, inOurWords);

export const peopleLayer = Layer.effect(
  People,
  Effect.map(Known, (known) =>
    People.of({
      kind: known.kind,
      ask: known.ask,
      // It reads the body of a sign-in, which can be larger than `limitBody` lets through.
      handle: (request) =>
        Effect.catchDefect(known.handle(request), (defect) =>
          isSiteError(defect) ? Effect.fail(defect) : Effect.die(defect),
        ),
      who: (request) => told(known.who(request)),
      agent: (request) => Effect.catchTags(known.agent(request), inOurWords),
      identity: (person) => told(known.identity(person)),
      roleOf: (item, identity) => told(known.roleOf(item, identity)),
      connecting: (by) => told(known.connecting(by)),
      rules: (organization) => told(known.rules(organization)),
      record: known.record,
      nameOf: (principal) =>
        told(known.call("describe", { principals: [principal] })).pipe(
          Effect.map(([listed]) => listed?.name),
        ),
      sharing: (request, by, item) => answerSharing(known, request, by, item),
    }),
  ),
);
