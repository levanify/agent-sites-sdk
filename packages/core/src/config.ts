/** Reads and checks settings from environment variables. Every target uses the same names. */
import { layer, People } from "@agent-access/client/effect";
import { Config, ConfigProvider, Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { SCOPES } from "./contracts.ts";
import type { Config as Settled } from "./ports.ts";

export type Env = Record<string, string | undefined>;

/** Something the person starting the server must fix. The message says which variable to set. */
export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", { message: Schema.String }) {}
const wrong = (message: string) => new ConfigError({ message });

/**
 * Settings from an environment. An empty one is the same as none. One of only spaces is a mistake that
 * has to be seen: with `MASTER_KEY=" "` a server must not start with a key of its own.
 */
export const providerOf = (env: Env) =>
  ConfigProvider.fromEnv({
    env: Object.fromEntries(
      Object.entries(env).flatMap(([name, value]) => (value ? [[name, value]] : [])),
    ),
  });

/** One setting as it was given, or null when it is not set. */
export const setting = (name: string): Effect.Effect<string | null, ConfigError> =>
  Config.option(Config.String(name)).pipe(
    Effect.map((value) => Option.getOrNull(value)),
    Effect.mapError(() => wrong(`${name} cannot be read.`)),
  );
/** One that nobody may see, not even in a log. */
export const secret = (name: string) =>
  Effect.map(setting(name), (value) => (value === null ? null : Redacted.make(value)));

/** One that has to be set, without spaces around it. `other` is where else it may be. */
export const need = Effect.fnUntraced(function* (name: string, what: string, other?: string) {
  const given = (yield* setting(name)) ?? (other === undefined ? null : yield* setting(other));
  return given?.trim() || (yield* wrong(`Set ${name} (${what}).`));
});

/** The development server: this machine only, so weak settings cannot expose anything. */
export const isLocalHost = (hostname: string) =>
  hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1";

/**
 * With `production`, or on any host that is not this machine, the app must use https and the sites
 * host must not contain the app host: pages written by agents would share a site with the console.
 */
export const readConfig = Effect.fnUntraced(function* (options: { production: boolean }) {
  const origin = yield* need("APP_ORIGIN", "the console's address: https://sites.example.com");
  const app = yield* Effect.fromResult(parseOrigin(origin));
  const host = yield* need("SITES_HOST", "the host sites are served under: example-sites.com");
  const sites = yield* Effect.fromResult(parseOrigin(`${app.protocol}//${host}`, "SITES_HOST"));
  if (options.production || !isLocalHost(app.hostname)) {
    if (app.protocol !== "https:")
      return yield* wrong(`APP_ORIGIN must start with https:// in production, not ${app.origin}.`);
    if (app.hostname === sites.hostname || app.hostname.endsWith(`.${sites.hostname}`))
      return yield* wrong(
        `SITES_HOST (${sites.hostname}) must not be the same as, or a parent of, the app host (${app.hostname}): ` +
          `a site could then act as the console. Set SITES_HOST to a separate domain, for example ` +
          `APP_ORIGIN=https://sites.example.com with SITES_HOST=example-sites.com.`,
      );
  }
  const masterKey = Redacted.make(
    yield* need("MASTER_KEY", "32 random bytes in base64: openssl rand -base64 32"),
  );
  if (keyBytes(Redacted.value(masterKey)) < 32)
    return yield* wrong(
      "MASTER_KEY must be at least 32 random bytes in base64. Make one with: openssl rand -base64 32",
    );
  return { appOrigin: app.origin, sitesHost: sites.host, masterKey } satisfies Settled as Settled;
});

/** Any of them decides who the people are. */
export const PEOPLE_SETTINGS = ["AGENT_ACCESS_URL", "HOST_APP_URL", "OWNER_KEY"] as const;

/** Agent Access, the app this is part of, or one person with the owner key: exactly one of them. */
export const peopleLayer = (
  { appOrigin }: Pick<Settled, "appOrigin">,
  options: { waitUntil?: (work: Promise<unknown>) => void } = {},
) =>
  layer({
    ...{ project: "agent-sites", origin: appOrigin, resource: `${appOrigin}/mcp`, scopes: SCOPES },
    ...options,
  }).pipe(
    Layer.catchTag("WrongSettings", ({ message }) =>
      Layer.effect(People, Effect.fail(wrong(message))),
    ),
  );

function parseOrigin(text: string, name = "APP_ORIGIN"): Result.Result<URL, ConfigError> {
  const url = URL.parse(text);
  if (url && /^https?:$/.test(url.protocol) && url.href === `${url.origin}/`)
    return Result.succeed(url);
  return Result.fail(
    wrong(
      name === "APP_ORIGIN"
        ? `APP_ORIGIN must be only a scheme and host, such as https://sites.example.com, not "${text}".`
        : `SITES_HOST must be only a host, such as example-sites.com, with no scheme or path.`,
    ),
  );
}

const keyBytes = (base64: string): number =>
  Result.match(
    Result.try(() => atob(base64)),
    { onSuccess: (bytes) => bytes.length, onFailure: () => 0 },
  );
