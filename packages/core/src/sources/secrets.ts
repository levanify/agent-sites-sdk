/**
 * Values an owner enters for a site's sources. Encrypted at rest, bound to one site, name and host,
 * and never returned: `resolve` is the only reader and its result goes into request headers.
 */
import { SECRET_REFERENCE, type Source, secretsUsed } from "@agent-sites/format";
import { Effect, Redacted } from "effect";
import { attribute, requirePerson } from "../actors.ts";
import { type Actor, Sites, type SourcesService } from "../contracts.ts";
import { all, guard, guarded, run, sql } from "../db/sql.ts";
import { refuse } from "../errors.ts";
import { attempt, certain } from "../library.ts";
import { Control, consoleUrl, Settings } from "../ports.ts";
import { logged } from "../sites/activity.ts";
import { nowText } from "../time.ts";
import { hostProblem, type SourceHeader } from "./fetch.ts";

export interface ResolvedHeaders {
  headers: SourceHeader[];
  /** The secret values in them, to keep out of messages and stored data. */
  values: string[];
  /** Secrets nobody has entered yet. The request cannot be sent while there are any. */
  missing: string[];
}

/** Names the key and layout, so that a later master key can be told apart from this one. */
const FORMAT = "v1";

export const makeSecrets = Effect.gen(function* () {
  const control = yield* Control;
  const config = yield* Settings;
  const sites = yield* Sites;
  let derived: CryptoKey | undefined;
  /** Not shared while it is made: on Cloudflare a request must not wait for the work of another. */
  const encryptionKey = Effect.suspend(() =>
    derived
      ? Effect.succeed(derived)
      : Effect.tap(deriveKey(Redacted.value(config.masterKey)), (key) =>
          Effect.sync(() => {
            derived = key;
          }),
        ),
  );

  const ownedSite = Effect.fnUntraced(function* (actor: Actor, siteId: string) {
    yield* Effect.fromResult(requirePerson(actor, "manage secrets", consoleUrl(config, siteId)));
    return yield* sites.get(actor, siteId, "owner");
  });

  const service: Pick<SourcesService, "listSecrets" | "setSecret" | "deleteSecret"> = {
    listSecrets: Effect.fn("Sources.listSecrets")(function* (actor, siteId) {
      const site = yield* ownedSite(actor, siteId);
      const rows = yield* all<{ name: string; host: string; created_at: string }>(
        control,
        sql`SELECT name, host, created_at FROM secrets WHERE site_id = ${site.id} ORDER BY name`,
      );
      return rows.map((row) => ({ name: row.name, host: row.host, createdAt: row.created_at }));
    }),

    setSecret: Effect.fn("Sources.setSecret")(function* (actor, siteId, input) {
      const site = yield* ownedSite(actor, siteId);
      const { name, host } = input;
      const value = input.value.trim();
      if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(name))
        return yield* refuse(
          "invalid",
          "A secret's name is capital letters, digits and _, starting with a letter, such as API_KEY.",
        );
      const problem = hostProblem(host, config);
      if (problem)
        return yield* refuse(
          "invalid",
          `${problem}. Enter the host of the source's URL, such as api.example.com.`,
        );
      // Responses that contain a secret are refused, and a very short one would match by accident.
      if (!/^[\x20-\x7e]{8,4000}$/.test(value))
        return yield* refuse(
          "invalid",
          "A secret's value must be 8 to 4000 plain characters on one line.",
        );
      const key = yield* encryptionKey;
      const ciphertext = yield* encrypt(key, value, `${site.id}/${name}/${host}`);
      const now = yield* nowText;
      yield* run(control, [
        sql`INSERT INTO secrets (site_id, name, host, ciphertext, created_at)
            VALUES (${site.id}, ${name}, ${host}, ${ciphertext}, ${now})
            ON CONFLICT (site_id, name) DO UPDATE SET host = excluded.host,
              ciphertext = excluded.ciphertext, created_at = excluded.created_at`,
        // Scheduled sources that were stuck, perhaps on this secret, get another try right away.
        sql`UPDATE sources SET next_run_at = ${now} WHERE site_id = ${site.id}
            AND next_run_at IS NOT NULL AND state IN ('waiting', 'failed')`,
        logged(site.id, now, attribute(actor, site.role), "secret.saved", { name, host }),
      ]);
    }),

    deleteSecret: Effect.fn("Sources.deleteSecret")(function* (actor, siteId, name) {
      const site = yield* ownedSite(actor, siteId);
      const at = yield* nowText;
      yield* guarded(
        control,
        [
          guard(sql`EXISTS (SELECT 1 FROM secrets WHERE site_id = ${site.id} AND name = ${name})`),
          sql`DELETE FROM secrets WHERE site_id = ${site.id} AND name = ${name}`,
          logged(site.id, at, attribute(actor, site.role), "secret.deleted", { name }),
        ],
        () => Effect.fail(refuse("not_found", `There is no secret "${name}".`)),
      );
    }),
  };

  const resolve = Effect.fnUntraced(function* (siteId: string, source: Source) {
    const host = new URL(source.url).hostname;
    const names = secretsUsed(source);
    const rows = names.length
      ? yield* all<{ name: string; host: string; ciphertext: string }>(
          control,
          sql`SELECT name, host, ciphertext FROM secrets WHERE site_id = ${siteId}`,
        )
      : [];
    const values = new Map<string, string>();
    for (const row of rows.filter(({ name }) => names.includes(name))) {
      if (row.host !== host)
        return yield* refuse(
          "forbidden",
          `The secret "${row.name}" may only be sent to ${row.host}, but this source fetches from ${host}. The site's owner can enter it again for ${host} at ${consoleUrl(config, siteId)}`,
        );
      const key = yield* encryptionKey;
      const plain = yield* decrypt(key, row.ciphertext, `${siteId}/${row.name}/${row.host}`);
      if (plain === null)
        return yield* refuse(
          "forbidden",
          `The secret "${row.name}" can no longer be read, probably because the server's master key changed. The site's owner can enter it again at ${consoleUrl(config, siteId)}`,
        );
      values.set(row.name, plain);
    }
    return {
      headers: Object.entries(source.headers).map(([name, template]) => {
        const value = template.replace(SECRET_REFERENCE, (_, used) => values.get(used) ?? "");
        return { name, value, secret: value !== template };
      }),
      values: [...values.values()],
      missing: names.filter((name) => !values.has(name)),
    } satisfies ResolvedHeaders;
  });

  return { service, resolve };
});

const deriveKey = Effect.fnUntraced(function* (masterKey: string) {
  const master = yield* certain(() =>
    crypto.subtle.importKey("raw", fromBase64(masterKey), "HKDF", false, ["deriveKey"]),
  );
  return yield* certain(() =>
    crypto.subtle.deriveKey(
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
    ),
  );
});

const encrypt = Effect.fnUntraced(function* (key: CryptoKey, value: string, boundTo: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = yield* certain(() =>
    crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(boundTo) }, key, utf8(value)),
  );
  return [FORMAT, toBase64(iv), toBase64(new Uint8Array(bytes))].join(".");
});

/** Null when it was written under another key or for another site, name or host. */
const decrypt = (key: CryptoKey, stored: string, boundTo: string) => {
  const [format, iv = "", bytes = ""] = stored.split(".");
  if (format !== FORMAT) return Effect.succeed(null);
  return attempt(() =>
    crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(iv), additionalData: utf8(boundTo) },
      key,
      fromBase64(bytes),
    ),
  ).pipe(
    Effect.map((plain) => new TextDecoder().decode(plain)),
    Effect.catchTag("LibraryFailed", () => Effect.succeed(null)),
  );
};

const utf8 = (text: string) => new TextEncoder().encode(text);
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
