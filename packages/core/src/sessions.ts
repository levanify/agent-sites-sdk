/** Codes and sessions that let a person who signed in at the console open one site as themselves. */
import { asUser } from "./actors.ts";
import type { SiteSessions } from "./contracts.ts";
import { first, sql } from "./db/sql.ts";
import { hashToken, newToken } from "./ids.ts";
import type { Context } from "./platform.ts";
import { keep, recall } from "./standing.ts";

const SECOND = 1000;
const LASTS = { code: 60 * SECOND, session: 7 * 24 * 60 * 60 * SECOND } as const;
type Kind = keyof typeof LASTS;

export function createSessions({ ports, people }: Context): SiteSessions {
  const { control } = ports;
  const now = () => ports.now().toISOString();

  async function make(kind: Kind, siteId: string, person: string): Promise<string> {
    const token = newToken(kind);
    const expiresAt = new Date(ports.now().getTime() + LASTS[kind]).toISOString();
    await control.batch([
      sql`DELETE FROM site_sessions WHERE expires_at <= ${now()}`,
      sql`INSERT INTO site_sessions (token_hash, kind, site_id, person, expires_at)
        VALUES (${await hashToken(token)}, ${kind}, ${siteId}, ${person}, ${expiresAt})`,
    ]);
    return token;
  }

  const find = async (kind: Kind, siteId: string, token: string) =>
    sql`SELECT person FROM site_sessions WHERE token_hash = ${await hashToken(token)}
      AND kind = ${kind} AND site_id = ${siteId} AND expires_at > ${now()}`;

  const drop = async (kind: Kind, siteId: string, token: string) =>
    sql`DELETE FROM site_sessions WHERE token_hash = ${await hashToken(token)}
      AND kind = ${kind} AND site_id = ${siteId}`;

  return {
    createCode: (user, siteId) => make("code", siteId, keep(people, user.identity, ports.now())),

    async redeem(siteId, code) {
      // One batch, so of two that arrive together only one finds it.
      const [found] = await control.batch([
        await find("code", siteId, code),
        await drop("code", siteId, code),
      ]);
      const person = found?.rows[0]?.person;
      return typeof person === "string" ? make("session", siteId, person) : null;
    },

    async user(siteId, token) {
      const row = await first<{ person: string }>(control, await find("session", siteId, token));
      const identity = row && (await recall(people, row.person, ports.now()));
      return identity && asUser(identity);
    },

    async end(siteId, token) {
      await control.batch([await drop("session", siteId, token)]);
    },
  };
}
