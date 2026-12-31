import { readFile } from "node:fs/promises";
import { type Blobs, certain, discard, LibraryFailed } from "@agent-sites/core";
import { AwsClient } from "aws4fetch";
import { Cache, Cause, Clock, Effect, Exit, Redacted, Schema } from "effect";
import type { S3Account, S3Credentials, S3Options, S3Role } from "./accounts.ts";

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
    const response = yield* certain((signal) =>
      client.fetch(`${base}/${path}`, { method, signal, body: (body as BodyInit) ?? null }),
    );
    if (response.ok || (response.status === 404 && method !== "PUT")) return response;
    const text = yield* certain(() => response.text());
    const detail = text.match(/<Code>(\w+)<\/Code>/)?.[1] ?? "";
    return yield* broken(
      `S3 ${method} failed with ${response.status} ${detail}. Check bucket ${bucket}.`,
    );
  });
  const sent = (method: string, key: string, body?: Uint8Array) =>
    Effect.flatMap(send(method, key, body), discard);
  return {
    put: (key, bytes) => sent("PUT", key, bytes),
    get: Effect.fnUntraced(function* (key) {
      const response = yield* send("GET", key);
      if (response.ok) return new Uint8Array(yield* certain(() => response.arrayBuffer()));
      const text = yield* certain(() => response.text());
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
export const awsCredentials = (account: S3Account): Effect.Effect<Effect.Effect<S3Credentials>> =>
  account.kind === "keys" ? Effect.succeed(Effect.succeed(account.keys)) : roleCredentials(account);

interface Lent {
  keys: S3Credentials;
  expires: number;
}

const askRole = Effect.fnUntraced(function* ({ url, token, tokenFile }: S3Role) {
  const authorization = tokenFile
    ? (yield* certain(() => readFile(tokenFile, "utf8"))).trim()
    : token && Redacted.value(token);
  const response = yield* Effect.tryPromise({
    try: (signal) => fetch(url, { headers: authorization ? { authorization } : {}, signal }),
    catch: (cause) => new LibraryFailed({ cause }),
  }).pipe(Effect.catchTag("LibraryFailed", ({ cause }) => Effect.die(cause)));
  if (!response.ok) return yield* broken(`AWS container credentials returned ${response.status}.`);
  const body: unknown = yield* certain(() => response.json());
  const role = yield* Schema.decodeUnknownEffect(Role)(body);
  const keys: S3Credentials = {
    accessKeyId: role.AccessKeyId,
    secretAccessKey: Redacted.make(role.SecretAccessKey),
    ...(role.Token && { sessionToken: Redacted.make(role.Token) }),
  };
  return { keys, expires: Date.parse(role.Expiration) };
});

const borrow = Effect.fnUntraced(function* (account: S3Role) {
  let last: Lent | undefined;
  const load = Effect.tap(askRole(account), (lent) =>
    Effect.sync(() => {
      last = lent;
    }),
  );
  const clock = yield* Clock.Clock;
  const left = ({ expires }: Lent) => expires - clock.currentTimeMillisUnsafe();
  const roles = yield* Cache.makeWith((_: "role") => Effect.timeout(load, 5_000), {
    capacity: 1,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) ? Math.max(0, left(exit.value) - REFRESH_BEFORE_MS) : 0,
  });
  return {
    current: Cache.get(roles, "role"),
    /** Those of before, while they still work. */
    before: () => (last && left(last) > 0 ? last : null),
  };
});

const roleCredentials = (account: S3Role) =>
  Effect.map(borrow(account), ({ current, before }) =>
    Effect.gen(function* () {
      const lent = yield* Effect.exit(current);
      if (Exit.isSuccess(lent)) return lent.value.keys;
      // The endpoint may be down for a moment only.
      return before()?.keys ?? (yield* Effect.die(Cause.squash(lent.cause)));
    }),
  );
