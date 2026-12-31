/** Codes and sessions that let a person who signed in at the console open one site as themselves. */
import { Effect, Layer } from "effect";
import { asUser } from "./actors.ts";
import { Sessions } from "./contracts.ts";
import { first, run, sql } from "./db/sql.ts";
import { hashToken, newToken } from "./ids.ts";
import { People } from "./people.ts";
import { Control } from "./ports.ts";
import { keep, recall } from "./standing.ts";
import { now, nowText } from "./time.ts";

const SECOND = 1000;
const LASTS = { code: 60 * SECOND, session: 7 * 24 * 60 * 60 * SECOND } as const;
type Kind = keyof typeof LASTS;

const make = Effect.gen(function* () {
  const control = yield* Control;
  const people = yield* People;

  const issue = Effect.fnUntraced(function* (kind: Kind, siteId: string, person: string) {
    const token = newToken(kind);
    const at = yield* now;
    const expiresAt = new Date(at.getTime() + LASTS[kind]).toISOString();
    yield* run(control, [
      sql`DELETE FROM site_sessions WHERE expires_at <= ${at.toISOString()}`,
      sql`INSERT INTO site_sessions (token_hash, kind, site_id, person, expires_at)
        VALUES (${yield* hashToken(token)}, ${kind}, ${siteId}, ${person}, ${expiresAt})`,
    ]);
    return token;
  });

  const find = Effect.fnUntraced(function* (kind: Kind, siteId: string, token: string) {
    return sql`SELECT person FROM site_sessions WHERE token_hash = ${yield* hashToken(token)}
      AND kind = ${kind} AND site_id = ${siteId} AND expires_at > ${yield* nowText}`;
  });

  const drop = Effect.fnUntraced(function* (kind: Kind, siteId: string, token: string) {
    return sql`DELETE FROM site_sessions WHERE token_hash = ${yield* hashToken(token)}
      AND kind = ${kind} AND site_id = ${siteId}`;
  });

  return Sessions.of({
    createCode: Effect.fn("Sessions.createCode")(function* (user, siteId) {
      return yield* issue("code", siteId, keep(people, user.identity, yield* now));
    }),

    redeem: Effect.fn("Sessions.redeem")(function* (siteId, code) {
      // One batch, so of two that arrive together only one finds it.
      const [found] = yield* run(control, [
        yield* find("code", siteId, code),
        yield* drop("code", siteId, code),
      ]);
      const person = found?.rows[0]?.person;
      return typeof person === "string" ? yield* issue("session", siteId, person) : null;
    }),

    user: Effect.fn("Sessions.user")(function* (siteId, token) {
      const row = yield* first<{ person: string }>(control, yield* find("session", siteId, token));
      const identity = row && (yield* recall(people, row.person, yield* now));
      return identity && asUser(identity);
    }),

    end: Effect.fn("Sessions.end")(function* (siteId, token) {
      yield* run(control, [yield* drop("session", siteId, token)]);
    }),
  });
});

export const sessionsLayer = Layer.effect(Sessions, make);
