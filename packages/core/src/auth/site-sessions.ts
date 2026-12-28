/** Sessions on sites: a site cannot see the console's cookie, so each gives out one of its own. */
import { first, sql } from "../db/sql.ts";
import { hashToken, newToken } from "../ids.ts";
import type { Ports } from "../ports.ts";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

export function createSiteSessions({ control, now }: Ports) {
  const timestamp = () => now().toISOString();
  const inMs = (ms: number) => new Date(now().getTime() + ms).toISOString();

  return {
    async createSiteCode(userId: string, siteId: string): Promise<string> {
      const code = newToken("code");
      await control.batch([
        sql`INSERT INTO auth_site_code (code_hash, site_id, user_id, expires_at)
            VALUES (${await hashToken(code)}, ${siteId}, ${userId}, ${inMs(MINUTE)})`,
      ]);
      return code;
    },
    /** Whom the code was made for. Uses it up. */
    async claimCode(siteId: string, code: string): Promise<string | null> {
      const claimed = await first<{ user_id: string }>(
        control,
        sql`DELETE FROM auth_site_code
            WHERE code_hash = ${await hashToken(code)} AND site_id = ${siteId}
              AND expires_at > ${timestamp()}
            RETURNING user_id`,
      );
      return claimed?.user_id ?? null;
    },
    /** `signedOutAt` as Agent Access gave it: a later one ends the session. */
    async start(siteId: string, userId: string, signedOutAt: string | null = null) {
      const token = newToken("site");
      await control.batch([
        sql`INSERT INTO auth_site_session (token_hash, site_id, user_id, expires_at, signed_out_at)
            VALUES (${await hashToken(token)}, ${siteId}, ${userId}, ${inMs(7 * DAY)}, ${signedOutAt})`,
      ]);
      return token;
    },
    async find(siteId: string, token: string) {
      return first<{ user_id: string; signed_out_at: string | null }>(
        control,
        sql`SELECT user_id, signed_out_at FROM auth_site_session
            WHERE token_hash = ${await hashToken(token)} AND site_id = ${siteId}
              AND expires_at > ${timestamp()}`,
      );
    },
    async endSiteSession(siteId: string, token: string): Promise<void> {
      await control.batch([
        sql`DELETE FROM auth_site_session
            WHERE token_hash = ${await hashToken(token)} AND site_id = ${siteId}`,
      ]);
    },
  };
}
