/** Reads and checks settings from environment variables. Every target uses the same names. */
import { type People, type Reaching, readPeople } from "@agent-access/client";
import { SCOPES } from "./contracts.ts";
import type { Config } from "./promises.ts";

export type Env = Record<string, string | undefined>;

/** Something the person starting the server must fix. The message says which variable to set. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** The development server: this machine only, so weak settings cannot expose anything. */
export const isLocalHost = (hostname: string) =>
  hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1";

/**
 * With `production`, or on any host that is not this machine, the app must use https and the sites
 * host must not contain the app host: pages written by agents would share a site with the console.
 */
export function readConfig(env: Env, options: { production: boolean }): Config {
  const app = parseOrigin(
    need(env, "APP_ORIGIN", "the console's address: https://sites.example.com"),
  );
  const sitesHost = need(env, "SITES_HOST", "the host sites are served under: example-sites.com");
  const sites = parseOrigin(`${app.protocol}//${sitesHost}`, "SITES_HOST");
  if (options.production || !isLocalHost(app.hostname)) {
    if (app.protocol !== "https:")
      throw new ConfigError(
        `APP_ORIGIN must start with https:// in production, not ${app.origin}.`,
      );
    if (app.hostname === sites.hostname || app.hostname.endsWith(`.${sites.hostname}`))
      throw new ConfigError(
        `SITES_HOST (${sites.hostname}) must not be the same as, or a parent of, the app host (${app.hostname}): ` +
          `a site could then act as the console. Set SITES_HOST to a separate domain, for example ` +
          `APP_ORIGIN=https://sites.example.com with SITES_HOST=example-sites.com.`,
      );
  }

  const masterKey = need(env, "MASTER_KEY", "32 random bytes in base64: openssl rand -base64 32");
  if (keyBytes(masterKey) < 32)
    throw new ConfigError(
      "MASTER_KEY must be at least 32 random bytes in base64. Make one with: openssl rand -base64 32",
    );
  return { appOrigin: app.origin, sitesHost: sites.host, masterKey };
}

/** Any of them decides who the people are. */
export const PEOPLE_SETTINGS = ["AGENT_ACCESS_URL", "HOST_APP_URL", "OWNER_KEY"] as const;

/** Agent Access, the app this is part of, or one person with the owner key: exactly one of them. */
export function connectPeople(env: Env, { appOrigin }: Config, reaching: Reaching = {}): People {
  try {
    return readPeople(env, {
      project: "agent-sites",
      origin: appOrigin,
      resource: `${appOrigin}/mcp`,
      scopes: SCOPES,
      ...reaching,
    });
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }
}

export function need(env: Env, name: string, what: string): string {
  const value = env[name]?.trim();
  if (!value) throw new ConfigError(`Set ${name} (${what}).`);
  return value;
}

function parseOrigin(text: string, name = "APP_ORIGIN"): URL {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`)
    throw new ConfigError(
      name === "APP_ORIGIN"
        ? `APP_ORIGIN must be only a scheme and host, such as https://sites.example.com, not "${text}".`
        : `SITES_HOST must be only a host, such as example-sites.com, with no scheme or path.`,
    );
  return url;
}

function keyBytes(base64: string): number {
  try {
    return atob(base64).length;
  } catch {
    return 0;
  }
}
