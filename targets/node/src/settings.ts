import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type Config,
  ConfigError,
  connectPeople,
  type Env,
  isLocalHost,
  need,
  PEOPLE_SETTINGS,
  type People,
  readConfig,
} from "@agent-sites/core";
import type { AzureAccount } from "./blobs/azure.ts";

export type BlobSettings =
  | { kind: "files" }
  | { kind: "s3"; bucket: string; region: string; endpoint?: string }
  | { kind: "azure"; account: AzureAccount; container: string };

export interface Settings {
  config: Config;
  people: People;
  port: number;
  trustProxy: boolean;
  dataDir: string;
  /** Postgres; SQLite in `dataDir` when absent. */
  databaseUrl?: string;
  /** Most connections to Postgres at once. */
  databasePool?: number;
  blobs: BlobSettings;
  /** Made here because nothing says who the people are. For whoever starts the server. */
  madeOwnerKey: string | null;
}

export function readSettings(env: Env): Settings {
  const production = env.NODE_ENV === "production";
  const port = readPort(env.PORT);
  const dataDir = resolve(env.DATA_DIR || "./.local");
  // On this machine nothing has to be set for a first try.
  const defaults = { APP_ORIGIN: `http://localhost:${port}`, SITES_HOST: `localhost:${port}` };
  const set: Env = { ...(production ? {} : defaults), ...given(env) };
  const keys = !production && isLocal(set.APP_ORIGIN) ? localKeys(dataDir) : null;
  const madeOwnerKey = keys && !PEOPLE_SETTINGS.some((name) => set[name]) ? keys.OWNER_KEY : null;
  const complete: Env = {
    ...(keys && { MASTER_KEY: keys.MASTER_KEY }),
    ...(madeOwnerKey && { OWNER_KEY: madeOwnerKey }),
    ...set,
  };
  const config = readConfig(complete, { production });
  return {
    config,
    people: connectPeople(complete, config),
    port,
    trustProxy: env.TRUST_PROXY === "1",
    dataDir,
    ...(env.DATABASE_URL && { databaseUrl: env.DATABASE_URL }),
    ...(env.DATABASE_POOL && { databasePool: readPool(env.DATABASE_POOL) }),
    blobs: readBlobs(env),
    madeOwnerKey,
  };
}

const given = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([, v]) => v));

const isLocal = (origin = "") => URL.canParse(origin) && isLocalHost(new URL(origin).hostname);

/** Made once and kept beside the data, so that secrets and sign-ins survive a restart. */
function localKeys(dataDir: string): { MASTER_KEY: string; OWNER_KEY: string } {
  const file = join(dataDir, "keys.json");
  mkdirSync(dataDir, { recursive: true });
  const keys = {
    MASTER_KEY: randomBytes(32).toString("base64"),
    OWNER_KEY: randomBytes(24).toString("hex"),
  };
  try {
    writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600, flag: "wx" });
    return keys;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return JSON.parse(readFileSync(file, "utf8")) as typeof keys;
  }
}

function readPort(text = "8787"): number {
  const port = Number(text || "8787");
  if (Number.isInteger(port) && port > 0 && port < 65_536) return port;
  throw new ConfigError(`PORT must be a number from 1 to 65535, not "${text}".`);
}

function readPool(text: string): number {
  const max = Number(text);
  if (Number.isInteger(max) && max > 0) return max;
  throw new ConfigError(`DATABASE_POOL must be a whole number from 1, not "${text}".`);
}

function readBlobs(env: Env): BlobSettings {
  const kind = env.BLOBS || "files";
  switch (kind) {
    case "files":
      return { kind };
    case "s3":
      return {
        kind,
        bucket: need(env, "S3_BUCKET", "the bucket for site files, because BLOBS=s3"),
        region: need({ S3_REGION: env.S3_REGION || env.AWS_REGION }, "S3_REGION", "as us-east-1"),
        ...(env.S3_ENDPOINT && { endpoint: env.S3_ENDPOINT }),
      };
    case "azure":
      return {
        kind,
        account: env.AZURE_STORAGE_CONNECTION_STRING
          ? { connectionString: env.AZURE_STORAGE_CONNECTION_STRING }
          : {
              accountUrl: need(
                env,
                "AZURE_STORAGE_ACCOUNT_URL",
                "https://<account>.blob.core.windows.net with a managed identity, or set AZURE_STORAGE_CONNECTION_STRING",
              ),
            },
        container: env.AZURE_STORAGE_CONTAINER || "agent-sites",
      };
    default:
      throw new ConfigError(`BLOBS must be files, s3 or azure, not "${kind}".`);
  }
}
