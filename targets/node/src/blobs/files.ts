import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Blobs } from "@agent-sites/core";
import { Effect } from "effect";

/** Files named by the hash of their key, so no key can point outside the folder. */
export function fileBlobs(root: string): Blobs["Service"] {
  const pathOf = (key: string) => {
    const hash = createHash("sha256").update(key).digest("hex");
    return join(root, hash.slice(0, 2), hash.slice(2));
  };
  const remove = (path: string) => Effect.promise(() => rm(path, { force: true }));
  return {
    put: Effect.fnUntraced(function* (key, bytes) {
      const path = pathOf(key);
      yield* Effect.promise(() => mkdir(dirname(path), { recursive: true }));
      // Written whole, then renamed: a reader or a crash never sees half a file.
      const temporary = `${path}.${randomUUID()}.tmp`;
      yield* write(temporary, bytes).pipe(
        Effect.andThen(Effect.promise(() => rename(temporary, path))),
        Effect.onError(() => remove(temporary)),
      );
    }),
    get: (key) =>
      Effect.tryPromise({ try: () => readFile(pathOf(key)), catch: (error) => error }).pipe(
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.catch((error) =>
          error instanceof Error && "code" in error && error.code === "ENOENT"
            ? Effect.succeed(null)
            : Effect.die(error),
        ),
      ),
    delete: (keys) =>
      Effect.forEach(keys, (key) => remove(pathOf(key)), { concurrency: 1, discard: true }),
  };
}

const write = (path: string, bytes: Uint8Array) =>
  Effect.acquireUseRelease(
    Effect.promise(() => open(path, "wx")),
    (file) =>
      Effect.promise(async () => {
        await file.writeFile(bytes);
        await file.sync();
      }),
    (file) => Effect.promise(() => file.close()),
  );
