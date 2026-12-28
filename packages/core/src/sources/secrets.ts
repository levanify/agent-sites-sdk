/**
 * Values an owner enters for a site's sources and webhooks. Encrypted at rest, bound to one site, name
 * and host, and never returned: `resolve` is the only reader and its result goes into requests.
 */
import { SECRET_REFERENCE } from "@agent-sites/format";
import { attribute, requirePerson } from "../actors.ts";
import type { Actor, SourcesService } from "../contracts.ts";
import { all, guard, guarded, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import type { Context } from "../platform.ts";
import { consoleUrl } from "../sites/access.ts";
import { logged } from "../sites/activity.ts";
import { retryWebhooks } from "../webhooks/tables.ts";
import { hostProblem } from "./fetch.ts";

type SecretMethods = Pick<SourcesService, "listSecrets" | "setSecret" | "deleteSecret">;

export interface Resolved {
  /** The texts by their keys, with the secrets filled in. */
  texts: Record<string, { value: string; secret: boolean }>;
  /** The secret values in them, to keep out of messages and stored data. */
  values: string[];
  /** Secrets nobody has entered yet. The request cannot be sent while there are any. */
  missing: string[];
}

/** Names the key and layout, so that a later master key can be told apart from this one. */
const FORMAT = "v1";

export function createSecrets(context: Context): SecretMethods & {
  /** `texts` may refer to secrets, which are only given out when they are for `host`. */
  resolve(siteId: string, host: string, texts: Record<string, string>): Promise<Resolved>;
} {
  const { ports, config, services } = context;
  let key: Promise<CryptoKey> | undefined;
  const encryptionKey = () => {
    key ??= deriveKey(config.masterKey);
    return key;
  };

  const ownedSite = (actor: Actor, siteId: string) => {
    requirePerson(actor, "manage secrets", consoleUrl(config, siteId));
    return services.sites.get(actor, siteId, "owner");
  };

  return {
    async listSecrets(actor, siteId) {
      const site = await ownedSite(actor, siteId);
      const rows = await all<{ name: string; host: string; created_at: string }>(
        ports.control,
        sql`SELECT name, host, created_at FROM secrets WHERE site_id = ${site.id} ORDER BY name`,
      );
      return rows.map((row) => ({ name: row.name, host: row.host, createdAt: row.created_at }));
    },

    async setSecret(actor, siteId, input) {
      const site = await ownedSite(actor, siteId);
      const { name, host } = input;
      const value = input.value.trim();
      if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(name))
        throw new SiteError(
          "invalid",
          "A secret's name is capital letters, digits and _, starting with a letter, such as API_KEY.",
        );
      const problem = hostProblem(host, config);
      if (problem)
        throw new SiteError(
          "invalid",
          `${problem}. Enter the host it is sent to, such as api.example.com.`,
        );
      // Responses that contain a secret are refused, and a very short one would match by accident.
      if (!/^[\x20-\x7e]{8,4000}$/.test(value))
        throw new SiteError(
          "invalid",
          "A secret's value must be 8 to 4000 plain characters on one line.",
        );
      const ciphertext = await encrypt(await encryptionKey(), value, `${site.id}/${name}/${host}`);
      const now = ports.now().toISOString();
      await ports.control.batch([
        sql`INSERT INTO secrets (site_id, name, host, ciphertext, created_at)
            VALUES (${site.id}, ${name}, ${host}, ${ciphertext}, ${now})
            ON CONFLICT (site_id, name) DO UPDATE SET host = excluded.host,
              ciphertext = excluded.ciphertext, created_at = excluded.created_at`,
        // Scheduled sources that were stuck, perhaps on this secret, get another try right away.
        sql`UPDATE sources SET next_run_at = ${now} WHERE site_id = ${site.id}
            AND next_run_at IS NOT NULL AND state IN ('waiting', 'failed')`,
        retryWebhooks(site.id, now),
        logged(site.id, now, attribute(actor, site.membership), "secret.saved", { name, host }),
      ]);
    },

    async deleteSecret(actor, siteId, name) {
      const site = await ownedSite(actor, siteId);
      const at = ports.now().toISOString();
      await guarded(
        ports.control,
        [
          guard(sql`EXISTS (SELECT 1 FROM secrets WHERE site_id = ${site.id} AND name = ${name})`),
          sql`DELETE FROM secrets WHERE site_id = ${site.id} AND name = ${name}`,
          logged(site.id, at, attribute(actor, site.membership), "secret.deleted", { name }),
        ],
        () => new SiteError("not_found", `There is no secret "${name}".`),
      );
    },

    async resolve(siteId, host, texts) {
      const names = Object.values(texts).flatMap((text) =>
        [...text.matchAll(SECRET_REFERENCE)].map((match) => match[1] as string),
      );
      const rows = names.length
        ? await all<{ name: string; host: string; ciphertext: string }>(
            ports.control,
            sql`SELECT name, host, ciphertext FROM secrets WHERE site_id = ${siteId}`,
          )
        : [];
      const values = new Map<string, string>();
      for (const row of rows.filter(({ name }) => names.includes(name))) {
        if (row.host !== host)
          throw new SiteError(
            "forbidden",
            `The secret "${row.name}" may only be sent to ${row.host}, but this address is on ${host}. The site's owner can enter it again for ${host} at ${consoleUrl(config, siteId)}`,
          );
        const plain = await decrypt(
          await encryptionKey(),
          row.ciphertext,
          `${siteId}/${row.name}/${row.host}`,
        );
        if (plain === null)
          throw new SiteError(
            "forbidden",
            `The secret "${row.name}" can no longer be read, probably because the server's master key changed. The site's owner can enter it again at ${consoleUrl(config, siteId)}`,
          );
        values.set(row.name, plain);
      }
      return {
        texts: Object.fromEntries(
          Object.entries(texts).map(([key, template]) => {
            const value = template.replace(SECRET_REFERENCE, (_, used) => values.get(used) ?? "");
            return [key, { value, secret: value !== template }];
          }),
        ),
        values: [...values.values()],
        missing: [...new Set(names)].filter((name) => !values.has(name)),
      };
    },
  };
}

async function deriveKey(masterKey: string): Promise<CryptoKey> {
  const master = await crypto.subtle.importKey("raw", fromBase64(masterKey), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: utf8("agent-sites source secrets v1"),
    },
    master,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encrypt(key: CryptoKey, value: string, boundTo: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8(boundTo) },
    key,
    utf8(value),
  );
  return [FORMAT, toBase64(iv), toBase64(new Uint8Array(bytes))].join(".");
}

/** Null when it was written under another key or for another site, name or host. */
async function decrypt(key: CryptoKey, stored: string, boundTo: string): Promise<string | null> {
  const [format, iv = "", bytes = ""] = stored.split(".");
  if (format !== FORMAT) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: utf8(boundTo) },
      key,
      fromBase64(bytes),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
