import { readFile } from "node:fs/promises";
import type { Blobs } from "@agent-sites/core";
import { AwsClient } from "aws4fetch";
import { Cache, Cause, Clock, Effect, Exit, Redacted, Schema } from "effect";

export interface S3Options {
  bucket: string;
  region: string;
  /** For anything that is not AWS: `https://<account>.r2.cloudflarestorage.com`, MinIO, ... */
  endpoint?: string;
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: Redacted.Redacted;
  sessionToken?: Redacted.Redacted;
}

/** Keys that stay, or the address where AWS gives this task keys of a few hours. */
export type S3Account =
  | { kind: "keys"; keys: S3Credentials }
  | { kind: "role"; url: string; token: Redacted.Redacted | null; tokenFile: string | null };

/** Something is wrong with the bucket or its keys, and nothing that a caller can do. */
const broken = (message: string) => Effect.die(new Error(message));

export function s3Blobs(
  { bucket, region, endpoint }: S3Options,
  credentials: Effect.Effect<S3Credentials>,
): Blobs["Service"] {
  const base = endpoint
    ? `${endpoint.replace(/\/$/, "")}/${bucket}`
    : `https://${bucket}.s3.${region}.amazonaws.com`;
  const send = Effect.fnUntraced(function* (method: string, key: string, body?: Uint8Array) {
    const path = key.split("/").map(encodeURIComponent).join("/");
    const { accessKeyId, secretAccessKey, sessionToken } = yield* credentials;
    // aws4fetch signs, and retries 429 and 5xx with backoff.
    const client = new AwsClient({
      ...{ accessKeyId, secretAccessKey: Redacted.value(secretAccessKey) },
      ...(sessionToken && { sessionToken: Redacted.value(sessionToken) }),
      ...{ region, service: "s3", retries: 4 },
    });
    const response = yield* Effect.promise((signal) =>
      client.fetch(`${base}/${path}`, { method, signal, body: (body as BodyInit) ?? null }),
    );
    if (response.ok || (response.status === 404 && method !== "PUT")) return response;
    const text = yield* Effect.promise(() => response.text());
    const detail = text.match(/<Code>(\w+)<\/Code>/)?.[1] ?? "";
    return yield* broken(
      `S3 ${method} failed with ${response.status} ${detail}. Check bucket ${bucket}.`,
    );
  });
  const sent = (method: string, key: string, body?: Uint8Array) =>
    Effect.flatMap(send(method, key, body), (response) =>
      Effect.promise(async () => response.body?.cancel()),
    );
  return {
    put: (key, bytes) => sent("PUT", key, bytes),
    get: Effect.fnUntraced(function* (key) {
      const response = yield* send("GET", key);
      if (response.ok) return new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()));
      const text = yield* Effect.promise(() => response.text());
      if (text.includes("NoSuchBucket"))
        return yield* broken(`S3 bucket ${bucket} does not exist.`);
      return null;
    }),
    delete: (keys) =>
      Effect.forEach(keys, (key) => sent("DELETE", key), { concurrency: 20, discard: true }),
  };
}

const REFRESH_BEFORE_MS = 5 * 60_000;

/** What AWS answers at the address of a task role. */
const Role = Schema.Struct({
  AccessKeyId: Schema.String,
  SecretAccessKey: Schema.String,
  Token: Schema.optional(Schema.NullOr(Schema.String)),
  Expiration: Schema.String,
});

/** Keys to sign with. Those of a role are asked for once, and again shortly before they end. */
export const awsCredentials = Effect.fnUntraced(function* (account: S3Account) {
  if (account.kind === "keys") return Effect.succeed(account.keys);
  const { url, tokenFile } = account;
  let current: { keys: S3Credentials; expires: number } | undefined;
  const load = Effect.gen(function* () {
    const token = tokenFile
      ? (yield* Effect.tryPromise(() => readFile(tokenFile, "utf8"))).trim()
      : account.token && Redacted.value(account.token);
    const response = yield* Effect.tryPromise((signal) =>
      fetch(url, { headers: token ? { authorization: token } : {}, signal }),
    );
    if (!response.ok)
      return yield* broken(`AWS container credentials returned ${response.status}.`);
    const body: unknown = yield* Effect.tryPromise(() => response.json());
    const role = yield* Schema.decodeUnknownEffect(Role)(body);
    const keys: S3Credentials = {
      accessKeyId: role.AccessKeyId,
      secretAccessKey: Redacted.make(role.SecretAccessKey),
      ...(role.Token && { sessionToken: Redacted.make(role.Token) }),
    };
    current = { keys, expires: Date.parse(role.Expiration) };
    return current;
  });
  const clock = yield* Clock.Clock;
  const lasts = (expires: number) =>
    Math.max(0, expires - clock.currentTimeMillisUnsafe() - REFRESH_BEFORE_MS);
  const roles = yield* Cache.makeWith((_: "role") => Effect.timeout(load, 5_000), {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? lasts(exit.value.expires) : 0),
  });
  return Cache.get(roles, "role").pipe(
    Effect.map(({ keys }) => keys),
    Effect.catchCause((cause) =>
      Effect.suspend(() =>
        // The endpoint is briefly down but the old keys still work.
        current && current.expires > clock.currentTimeMillisUnsafe()
          ? Effect.succeed(current.keys)
          : Effect.die(Cause.squash(cause)),
      ),
    ),
  );
});
