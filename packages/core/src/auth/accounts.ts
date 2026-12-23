/** People: who exists, the server's owner, one-use sign-in links, and sessions on sites. */
import { z } from "zod";
import type { User, UserActor } from "../contracts.ts";
import { all, first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newId, newToken } from "../ids.ts";
import type { Ports, Statement } from "../ports.ts";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

interface UserRow {
  id: string;
  name: string;
  email: string;
  email_verified: number;
  is_admin: number;
}
const toUser = (row: UserRow): User => ({
  id: row.id,
  name: row.name,
  email: row.email,
  isAdmin: row.is_admin === 1,
});
const toActor = (row: UserRow): UserActor => ({
  kind: "user",
  userId: row.id,
  name: row.name,
  email: row.email,
});

const Person = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  name: z.string().trim().min(1).max(100),
});
function parsePerson(input: { email: string; name: string }) {
  const result = Person.safeParse(input);
  if (!result.success) throw new SiteError("invalid", "Enter a name and a full email address.");
  return result.data;
}

export interface SignInLink {
  email: string;
  name: string;
  from_admin: number;
  return_to: string;
}

export function createAccounts(ports: Ports) {
  const { control } = ports;
  const inMs = (ms: number) => new Date(ports.now().getTime() + ms).toISOString();
  const timestamp = () => ports.now().toISOString();

  const byEmail = (email: string) =>
    first<UserRow>(
      control,
      sql`SELECT * FROM auth_user WHERE email = ${email.trim().toLowerCase()}`,
    );
  const admin = () => first<UserRow>(control, sql`SELECT * FROM auth_user WHERE is_admin = 1`);

  /** Null when the address already has an account. */
  async function create(person: { email: string; name: string }, verified: boolean) {
    const at = timestamp();
    const row = await first<{ id: string }>(
      control,
      sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
          VALUES (${newId("user")}, ${person.name}, ${person.email}, ${verified ? 1 : 0}, ${at}, ${at})
          ON CONFLICT (email) DO NOTHING RETURNING id`,
    );
    return row?.id ?? null;
  }

  /**
   * The account for an address that the server's owner vouches for. If it was made from an invite,
   * somebody else may have opened that invite first, so everything done with it so far is cut off.
   */
  async function vouchedFor(person: { email: string; name: string }): Promise<string> {
    const created = await create(person, true);
    if (created) return created;
    const user = await byEmail(person.email);
    if (!user) throw new SiteError("conflict", "That account just changed. Try again.");
    if (!user.email_verified)
      await control.batch([
        sql`UPDATE auth_user SET email_verified = 1 WHERE id = ${user.id}`,
        sql`DELETE FROM auth_session WHERE user_id = ${user.id}`,
        sql`DELETE FROM auth_site_session WHERE user_id = ${user.id}`,
        sql`DELETE FROM auth_site_code WHERE user_id = ${user.id}`,
        sql`DELETE FROM auth_api_key WHERE user_id = ${user.id}`,
        sql`DELETE FROM auth_oauth_access_token WHERE user_id = ${user.id}`,
        sql`DELETE FROM auth_oauth_refresh_token WHERE user_id = ${user.id}`,
        sql`DELETE FROM auth_oauth_consent WHERE user_id = ${user.id}`,
      ]);
    return user.id;
  }

  async function createLink(
    person: { email: string; name: string },
    fromAdmin: boolean,
    returnTo: string,
  ): Promise<string> {
    const token = newToken("signin");
    await control.batch([
      sql`INSERT INTO auth_sign_in_link (token_hash, email, name, from_admin, return_to, expires_at)
          VALUES (${await hashToken(token)}, ${person.email}, ${person.name}, ${fromAdmin ? 1 : 0},
                  ${returnTo}, ${inMs(7 * DAY)})`,
    ]);
    return token;
  }

  return {
    async user(id: string): Promise<User | null> {
      const row = await first<UserRow>(control, sql`SELECT * FROM auth_user WHERE id = ${id}`);
      return row && toUser(row);
    },
    async findByEmail(email: string): Promise<User | null> {
      const row = await byEmail(email);
      return row && toUser(row);
    },
    async list(): Promise<User[]> {
      return (await all<UserRow>(control, sql`SELECT * FROM auth_user ORDER BY name, id`)).map(
        toUser,
      );
    },

    hasAdmin: async () => (await admin()) !== null,
    /** Whoever holds the owner key. Makes the account the first time; ignores `person` after that. */
    async adminId(person: { email: string; name: string }): Promise<string> {
      const existing = await admin();
      if (existing) return existing.id;
      const id = await vouchedFor(parsePerson(person));
      await control.batch([
        sql`UPDATE auth_user SET is_admin = 1
            WHERE id = ${id} AND NOT EXISTS (SELECT 1 FROM auth_user WHERE is_admin = 1)`,
      ]);
      return (await admin())?.id ?? id;
    },

    createAdminLink: (person: { email: string; name: string }) =>
      createLink(parsePerson(person), true, "/"),
    async createInviteLink(email: string, returnTo: string): Promise<string | null> {
      if (await byEmail(email)) return null;
      const name = email.trim().split("@")[0] ?? "";
      return createLink(parsePerson({ email, name }), false, returnTo);
    },
    async peekLink(token: string): Promise<SignInLink | null> {
      return first<SignInLink>(
        control,
        sql`SELECT email, name, from_admin, return_to FROM auth_sign_in_link
            WHERE token_hash = ${await hashToken(token)} AND expires_at > ${timestamp()}`,
      );
    },
    /** Uses the link up. `userId` is null when it may not sign anyone in, see `signInLinkFor`. */
    async useLink(token: string, invitesMaySignIn: boolean) {
      const link = await first<SignInLink>(
        control,
        sql`DELETE FROM auth_sign_in_link
            WHERE token_hash = ${await hashToken(token)} AND expires_at > ${timestamp()}
            RETURNING email, name, from_admin, return_to`,
      );
      if (!link) return null;
      const userId = link.from_admin
        ? await vouchedFor(link)
        : invitesMaySignIn
          ? await create(link, false)
          : null;
      return { userId, returnTo: link.return_to };
    },

    /**
     * Counts a try and says whether it was one too many. `each` is per address. `all`, for things
     * strangers may fill our tables with, is for the whole server and locks everybody out when
     * reached, so do not use it for sign-in.
     */
    async tooMany(
      what: string,
      request: Request,
      most: { each: number; all?: number; minutes: number },
    ): Promise<boolean> {
      const window = Math.floor(ports.now().getTime() / (most.minutes * MINUTE));
      const count = (who: string) =>
        sql`INSERT INTO auth_attempt (bucket, count, expires_at)
            VALUES (${`${what}:${window}:${who}`}, 1, ${inMs(most.minutes * MINUTE)})
            ON CONFLICT (bucket) DO UPDATE SET count = auth_attempt.count + 1 RETURNING count`;
      // Set by our own host, which overwrites anything the caller sent.
      const address = request.headers.get("x-forwarded-for") ?? "unknown";
      const tries = async (who: string) =>
        (await first<{ count: number }>(control, count(who)))?.count ?? 0;
      if ((await tries(`from ${address}`)) > most.each) return true;
      return most.all !== undefined && (await tries("all")) > most.all;
    },

    async createSiteCode(userId: string, siteId: string): Promise<string> {
      const code = newToken("code");
      await control.batch([
        sql`INSERT INTO auth_site_code (code_hash, site_id, user_id, expires_at)
            VALUES (${await hashToken(code)}, ${siteId}, ${userId}, ${inMs(MINUTE)})`,
      ]);
      return code;
    },
    async redeemSiteCode(siteId: string, code: string) {
      const claimed = await first<{ user_id: string }>(
        control,
        sql`DELETE FROM auth_site_code
            WHERE code_hash = ${await hashToken(code)} AND site_id = ${siteId}
              AND expires_at > ${timestamp()}
            RETURNING user_id`,
      );
      if (!claimed) return null;
      const user = await first<UserRow>(
        control,
        sql`SELECT * FROM auth_user WHERE id = ${claimed.user_id}`,
      );
      if (!user) return null;
      const token = newToken("site");
      await control.batch([
        sql`INSERT INTO auth_site_session (token_hash, site_id, user_id, expires_at)
            VALUES (${await hashToken(token)}, ${siteId}, ${user.id}, ${inMs(7 * DAY)})`,
      ]);
      return { token, user: toActor(user) };
    },
    async siteUser(siteId: string, token: string): Promise<UserActor | null> {
      const row = await first<UserRow>(
        control,
        sql`SELECT u.* FROM auth_site_session s JOIN auth_user u ON u.id = s.user_id
            WHERE s.token_hash = ${await hashToken(token)} AND s.site_id = ${siteId}
              AND s.expires_at > ${timestamp()}`,
      );
      return row && toActor(row);
    },
    async endSiteSession(siteId: string, token: string): Promise<void> {
      await control.batch([
        sql`DELETE FROM auth_site_session
            WHERE token_hash = ${await hashToken(token)} AND site_id = ${siteId}`,
      ]);
    },
  };
}

/** Rows nobody can use any more. better-auth's tables go by its clock, ours by the port's. */
export function expiredRows(now: Date): Statement[] {
  const theirs = ["session", "verification", "oauth_access_token", "oauth_refresh_token"];
  const ours = ["sign_in_link", "site_code", "site_session", "attempt"];
  return [
    ...theirs.map((name) => ({ name, at: new Date() })),
    { name: "oauth_client_assertion", at: new Date() },
    ...ours.map((name) => ({ name, at: now })),
  ].map(({ name, at }) => ({
    sql: `DELETE FROM auth_${name} WHERE expires_at < ?`,
    params: [at.toISOString()],
  }));
}
