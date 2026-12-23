/** Agents a person has let in: OAuth clients they approved, and API keys they made. */
import type { AgentActor, Connection, Scope, UserActor } from "../contracts.ts";
import { all, first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newId, newToken } from "../ids.ts";
import type { Ports, Statement } from "../ports.ts";
import { isGuest, keepClients } from "./accounts.ts";

const KEY_PREFIX = "ask";
const SCOPES: Scope[] = ["read", "write", "publish"];
/** In a fixed order, without `offline_access`, which matters to OAuth but is not a permission. */
const onlyScopes = (names: string[]) => SCOPES.filter((scope) => names.includes(scope));

interface Grant {
  connection_id: string;
  client_name: string | null;
  last_used_at: string | null;
  user_id: string;
  user_name: string;
  user_email: string;
  email_verified: number;
}

export const clientLabel = (name: string | null) =>
  // Control and direction characters could make one name look like another.
  name?.replace(/\p{C}/gu, "").trim().slice(0, 60) || "Unnamed app";

export function createConnections(ports: Ports, resource: string) {
  const { control } = ports;
  const keepLastUsed = (table: "auth_oauth_consent" | "auth_api_key", grant: Grant) => {
    const minuteAgo = new Date(ports.now().getTime() - 60_000).toISOString();
    if (grant.last_used_at && grant.last_used_at > minuteAgo) return;
    ports.defer(
      control.batch([
        {
          sql: `UPDATE ${table} SET last_used_at = ? WHERE id = ?`,
          params: [ports.now().toISOString(), grant.connection_id],
        },
      ]),
    );
  };
  const toAgent = (grant: Grant, scopes: Scope[], siteIds: string[] | null): AgentActor => ({
    kind: "agent",
    userId: grant.user_id,
    name: grant.user_name,
    email: grant.user_email,
    guest: isGuest(grant),
    clientId: grant.connection_id,
    clientName: clientLabel(grant.client_name),
    scopes,
    siteIds,
  });

  async function fromKey(key: string): Promise<AgentActor | null> {
    const row = await first<Grant & { scopes: string; site_ids: string | null }>(
      control,
      sql`SELECT k.id AS connection_id, k.name AS client_name, k.last_used_at, k.scopes, k.site_ids,
                 u.id AS user_id, u.name AS user_name, u.email AS user_email, u.email_verified
          FROM auth_api_key k JOIN auth_user u ON u.id = k.user_id
          WHERE k.key_hash = ${await hashToken(key)}`,
    );
    if (!row) return null;
    keepLastUsed("auth_api_key", row);
    return toAgent(row, JSON.parse(row.scopes), row.site_ids && JSON.parse(row.site_ids));
  }

  /**
   * Joined to the consent, so a token is worth nothing once the consent is gone, even one issued by
   * a request that was under way at that moment. For the same reason it can do no more than the
   * person's latest answer on the consent page.
   */
  async function fromAccessToken(token: string): Promise<AgentActor | null> {
    const row = await first<Grant & { scopes: string; resources: string | null; allowed: string }>(
      control,
      sql`SELECT g.id AS connection_id, c.name AS client_name, g.last_used_at, t.scopes, t.resources,
                 g.scopes AS allowed, u.id AS user_id, u.name AS user_name, u.email AS user_email, u.email_verified
          FROM auth_oauth_access_token t
          JOIN auth_oauth_consent g ON g.client_id = t.client_id AND g.user_id = t.user_id
          JOIN auth_oauth_client c ON c.client_id = t.client_id
          JOIN auth_user u ON u.id = t.user_id
          WHERE t.token = ${await hashToken(token)} AND t.revoked IS NULL
            AND t.expires_at > ${new Date().toISOString()}
            AND t.confirmation IS NULL`, // bound to a key the caller would have to prove; not a bearer token
    );
    if (!row) return null;
    const audience: string[] = JSON.parse(row.resources ?? "[]");
    if (!audience.includes(resource)) return null;
    keepLastUsed("auth_oauth_consent", row);
    const allowed: string[] = JSON.parse(row.allowed);
    const granted: string[] = JSON.parse(row.scopes);
    return toAgent(row, onlyScopes(granted.filter((scope) => allowed.includes(scope))), null);
  }

  return {
    async agent(request: Request): Promise<AgentActor | null> {
      const token = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) return null;
      return token.startsWith(`${KEY_PREFIX}_`) ? fromKey(token) : fromAccessToken(token);
    },

    async list({ userId }: UserActor): Promise<Connection[]> {
      type Row = {
        id: string;
        kind: Connection["kind"];
        name: string | null;
        scopes: string;
        site_ids: string | null;
        created_at: string;
        last_used_at: string | null;
      };
      const rows = await all<Row>(
        control,
        sql`SELECT g.id, 'oauth' AS kind, c.name, g.scopes, NULL AS site_ids, g.created_at, g.last_used_at
            FROM auth_oauth_consent g JOIN auth_oauth_client c ON c.client_id = g.client_id
            WHERE g.user_id = ${userId}
            UNION ALL
            SELECT id, 'api_key' AS kind, name, scopes, site_ids, created_at, last_used_at
            FROM auth_api_key WHERE user_id = ${userId}
            ORDER BY created_at DESC`,
      );
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        name: clientLabel(row.name),
        scopes: onlyScopes(JSON.parse(row.scopes)),
        siteIds: row.site_ids ? JSON.parse(row.site_ids) : null,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      }));
    },

    async createKey(
      actor: UserActor,
      input: { name: string; scopes: Scope[]; siteIds: string[] | null },
    ): Promise<{ connection: Connection; key: string }> {
      const name = input.name.trim();
      const scopes = onlyScopes(input.scopes);
      if (!name || name.length > 60)
        throw new SiteError("invalid", "Give the key a name of 1 to 60 characters.");
      if (!scopes.length)
        throw new SiteError("invalid", "Choose at least one of read, write and publish.");
      if (input.siteIds?.length === 0)
        throw new SiteError("invalid", "Choose at least one site, or allow all sites.");
      const key = newToken(KEY_PREFIX);
      const id = newId("key");
      const createdAt = ports.now().toISOString();
      const siteIds = input.siteIds && JSON.stringify(input.siteIds);
      await control.batch([
        sql`INSERT INTO auth_api_key (id, key_hash, user_id, name, scopes, site_ids, created_at)
            VALUES (${id}, ${await hashToken(key)}, ${actor.userId}, ${name},
                    ${JSON.stringify(scopes)}, ${siteIds}, ${createdAt})`,
      ]);
      const { siteIds: sites } = input;
      return {
        key,
        connection: {
          id,
          kind: "api_key",
          name,
          scopes,
          siteIds: sites,
          createdAt,
          lastUsedAt: null,
        },
      };
    },

    /**
     * Before allowing a client with no connection. A code or token from an earlier connection, or
     * from a request that crossed with its removal, would otherwise come back to life.
     */
    async forgetEarlier(userId: string, clientId: string): Promise<void> {
      const none = sql`NOT EXISTS (SELECT 1 FROM auth_oauth_consent
        WHERE user_id = ${userId} AND client_id = ${clientId})`;
      const drop = (table: string, which: Statement): Statement => ({
        sql: `DELETE FROM ${table} WHERE ${which.sql} AND ${none.sql}`,
        params: [...(which.params ?? []), ...(none.params ?? [])],
      });
      const theirs = sql`user_id = ${userId} AND client_id = ${clientId}`;
      // Codes are kept as JSON. This means "contains" in both databases; D1 limits LIKE to 50 bytes.
      const codes = sql`REPLACE(value, ${`"userId":${JSON.stringify(userId)}`}, '') <> value
        AND REPLACE(value, ${`"client_id":${JSON.stringify(clientId)}`}, '') <> value`;
      await control.batch([
        drop("auth_oauth_access_token", theirs),
        drop("auth_oauth_refresh_token", theirs),
        drop("auth_verification", codes),
      ]);
    },

    async revoke({ userId }: UserActor, id: string): Promise<void> {
      const grant = sql`(SELECT client_id FROM auth_oauth_consent WHERE id = ${id} AND user_id = ${userId})`;
      const tokensIn = (table: string) => ({
        sql: `DELETE FROM ${table} WHERE user_id = ? AND client_id IN ${grant.sql}`,
        params: [userId, ...(grant.params ?? [])],
      });
      const [, , , consent, key] = await control.batch([
        keepClients(sql`id = ${id} AND user_id = ${userId}`),
        tokensIn("auth_oauth_access_token"),
        tokensIn("auth_oauth_refresh_token"),
        sql`DELETE FROM auth_oauth_consent WHERE id = ${id} AND user_id = ${userId}`,
        sql`DELETE FROM auth_api_key WHERE id = ${id} AND user_id = ${userId}`,
      ]);
      if (!consent?.changes && !key?.changes)
        throw new SiteError("not_found", "That connection does not exist or was already removed.");
    },
  };
}
