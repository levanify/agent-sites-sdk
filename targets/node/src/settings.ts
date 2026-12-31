/** Every setting of the Node server, read once when it starts. */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type Config,
  ConfigError,
  type Env,
  isLocalHost,
  LibraryFailed,
  need,
  PEOPLE_SETTINGS,
  peopleLayer,
  providerOf,
  readConfig,
  secret,
  setting,
} from "@agent-sites/core";
import { ConfigProvider, Effect, Layer, Redacted, Schema } from "effect";
import type { AzureAccount, S3Account, S3Options } from "./blobs/accounts.ts";

export type BlobSettings =
  | { kind: "files" }
  | ({ kind: "s3"; account: S3Account } & S3Options)
  | { kind: "azure"; account: AzureAccount; container: string };

export type Settings = Effect.Success<ReturnType<typeof readSettings>>;

/** From the environment of this process, unless a test gives another. */
export const readSettings = (env: Env = process.env) =>
  Effect.provideService(read, ConfigProvider.ConfigProvider, providerOf(env));

const read = Effect.gen(function* () {
  const own = yield* ConfigProvider.ConfigProvider;
  const production = (yield* setting("NODE_ENV")) === "production";
  const port = yield* wholeNumber("PORT", { from: 1, to: 65_535, none: 8787 });
  const dataDir = resolve((yield* setting("DATA_DIR")) ?? "./.local");
  // On this machine nothing has to be set for a first try.
  const defaults = { APP_ORIGIN: `http://localhost:${port}`, SITES_HOST: `localhost:${port}` };
  const origin = (yield* setting("APP_ORIGIN")) ?? defaults.APP_ORIGIN;
  const isLocal = isLocalHost(URL.parse(origin)?.hostname ?? "");
  const keys = !production && isLocal ? yield* localKeys(dataDir) : null;
  const who = yield* Effect.forEach(PEOPLE_SETTINGS, setting, { concurrency: 1 });
  const madeOwnerKey = keys && who.every((value) => value === null) ? keys.OWNER_KEY : null;

  const complete = ConfigProvider.orElse(
    own,
    providerOf({
      ...(production ? {} : defaults),
      ...(keys && { MASTER_KEY: keys.MASTER_KEY }),
      ...(madeOwnerKey && { OWNER_KEY: madeOwnerKey }),
    }),
  );
  const config: Config = yield* readConfig({ production }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, complete),
  );
  return {
    ...{ config, port, dataDir },
    people: Layer.provide(peopleLayer(config), ConfigProvider.layer(complete)),
    trustProxy: (yield* setting("TRUST_PROXY")) === "1",
    /** Postgres; SQLite in `dataDir` when there is none. */
    databaseUrl: yield* secret("DATABASE_URL"),
    /** Most connections to Postgres at once. */
    databasePool: yield* wholeNumber("DATABASE_POOL", { from: 1, none: undefined }),
    blobs: yield* readBlobs,
    /** Made here because nothing says who the people are. For whoever starts the server. */
    madeOwnerKey: madeOwnerKey === null ? null : Redacted.make(madeOwnerKey),
  };
});

const Keys = Schema.fromJsonString(
  Schema.Struct({ MASTER_KEY: Schema.String, OWNER_KEY: Schema.String }),
);

/** Made once and kept beside the data, so that secrets and sign-ins survive a restart. */
const localKeys = Effect.fnUntraced(function* (dataDir: string) {
  const file = join(dataDir, "keys.json");
  mkdirSync(dataDir, { recursive: true });
  const keys = {
    MASTER_KEY: randomBytes(32).toString("base64"),
    OWNER_KEY: randomBytes(24).toString("hex"),
  };
  const write = Effect.try({
    try: () => writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600, flag: "wx" }),
    catch: (cause) => new LibraryFailed({ cause }),
  });
  const kept = Effect.suspend(() => Schema.decodeUnknownEffect(Keys)(readFileSync(file, "utf8")));
  return yield* Effect.as(write, keys).pipe(
    Effect.catchTag("LibraryFailed", ({ cause }) =>
      cause instanceof Error && "code" in cause && cause.code === "EEXIST"
        ? kept
        : Effect.die(cause),
    ),
    // Only we write it, so a broken one is a fault that whoever runs the server has to see.
    Effect.catchTag("SchemaError", (error) => Effect.die(error)),
  );
});

const wholeNumber = Effect.fnUntraced(function* <None>(
  name: string,
  { from, to = Number.MAX_SAFE_INTEGER, none }: { from: number; to?: number; none: None },
) {
  const text = yield* setting(name);
  if (text === null) return none;
  const number = Number(text);
  if (Number.isInteger(number) && number >= from && number <= to) return number;
  const range = to === 65_535 ? "a number from 1 to 65535" : `a whole number from ${from}`;
  return yield* new ConfigError({ message: `${name} must be ${range}, not "${text}".` });
});

const readBlobs = Effect.gen(function* () {
  const kind = (yield* setting("BLOBS")) ?? "files";
  switch (kind) {
    case "files":
      return { kind } satisfies BlobSettings as BlobSettings;
    case "s3":
      return yield* readS3;
    case "azure":
      return yield* readAzure;
    default:
      return yield* new ConfigError({
        message: `BLOBS must be files, s3 or azure, not "${kind}".`,
      });
  }
});

const readS3 = Effect.gen(function* () {
  const bucket = yield* need("S3_BUCKET", "the bucket for site files, because BLOBS=s3");
  const region =
    (yield* setting("S3_REGION")) ??
    (yield* setting("AWS_REGION")) ??
    (yield* need("S3_REGION", "as us-east-1"));
  const endpoint = yield* setting("S3_ENDPOINT");
  const account = yield* readS3Account;
  return {
    ...{ kind: "s3" as const, bucket, region, account },
    ...(endpoint && { endpoint }),
  };
});

/** Keys from the environment, or the role of the ECS or Fargate task (also EKS Pod Identity). */
export const readS3Account = Effect.gen(function* () {
  const accessKeyId = yield* setting("AWS_ACCESS_KEY_ID");
  const secretAccessKey = yield* secret("AWS_SECRET_ACCESS_KEY");
  if (accessKeyId && secretAccessKey) {
    const sessionToken = yield* secret("AWS_SESSION_TOKEN");
    const keys = { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) };
    return { kind: "keys", keys } satisfies S3Account as S3Account;
  }
  const path = yield* setting("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
  const url = path
    ? `http://169.254.170.2${path}`
    : yield* setting("AWS_CONTAINER_CREDENTIALS_FULL_URI");
  if (!url)
    return yield* new ConfigError({
      message:
        "BLOBS=s3 needs credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run as an ECS task with a task role.",
    });
  return {
    ...{ kind: "role" as const, url },
    token: yield* secret("AWS_CONTAINER_AUTHORIZATION_TOKEN"),
    tokenFile: yield* setting("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"),
  };
});

const readAzure = Effect.gen(function* () {
  const connectionString = yield* secret("AZURE_STORAGE_CONNECTION_STRING");
  const account: AzureAccount = connectionString
    ? { connectionString }
    : {
        accountUrl: yield* need(
          "AZURE_STORAGE_ACCOUNT_URL",
          "https://<account>.blob.core.windows.net with a managed identity, or set AZURE_STORAGE_CONNECTION_STRING",
        ),
      };
  const container = (yield* setting("AZURE_STORAGE_CONTAINER")) ?? "agent-sites";
  return { kind: "azure" as const, account, container };
});
