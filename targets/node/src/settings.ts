import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type Config,
  ConfigError,
  type Env,
  isLocalHost,
  need,
  readConfig,
} from "@agent-sites/core";
import type { AzureAccount } from "./blobs/azure.ts";

export type BlobSettings =
  | { kind: "files" }
  | { kind: "s3"; bucket: string; region: string; endpoint?: string }
  | { kind: "azure"; account: AzureAccount; container: string };

export interface Settings {
  config: Config;
  port: number;
  trustProxy: boolean;
  dataDir: string;
  /** Postgres; SQLite in `dataDir` when absent. */
  databaseUrl?: string;
  blobs: BlobSettings;
  /** Print the owner key at start: only for a server that only this machine can reach. */
  showOwnerKey: boolean;
}

export function readSettings(env: Env): Settings {
  const production = env.NODE_ENV === "production";
  const port = readPort(env.PORT);
  const dataDir = resolve(env.DATA_DIR || "./.local");
  const complete = production ? env : { ...developmentDefaults(port, dataDir, env), ...given(env) };
  const config = readConfig(complete, { production });
  return {
    config,
    port,
    trustProxy: env.TRUST_PROXY === "1",
    dataDir,
    databaseUrl: env.DATABASE_URL || undefined,
    blobs: readBlobs(env),
    showOwnerKey: !production && !config.access && isLocalHost(new URL(config.appOrigin).hostname),
  };
}

const given = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([, v]) => v));

/** Nothing to set for a first try. The keys are made once and kept, so sessions survive a restart. */
function developmentDefaults(port: number, dataDir: string, env: Env): Env {
  const defaults = { APP_ORIGIN: `http://localhost:${port}`, SITES_HOST: `localhost:${port}` };
  if (env.MASTER_KEY && env.OWNER_KEY) return defaults;
  const file = join(dataDir, "keys.json");
  mkdirSync(dataDir, { recursive: true });
  const keys = {
    MASTER_KEY: randomBytes(32).toString("base64"),
    OWNER_KEY: randomBytes(24).toString("hex"),
  };
  try {
    writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return { ...defaults, ...(JSON.parse(readFileSync(file, "utf8")) as typeof keys) };
  }
  return { ...defaults, ...keys };
}

function readPort(text = "8787"): number {
  const port = Number(text || "8787");
  if (Number.isInteger(port) && port > 0 && port < 65_536) return port;
  throw new ConfigError(`PORT must be a number from 1 to 65535, not "${text}".`);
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
        endpoint: env.S3_ENDPOINT || undefined,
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
