import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { attempt, type Blobs, certain } from "@agent-sites/core";
import { Effect } from "effect";

/** Files named by the hash of their key, so no key can point outside the folder. */
export function fileBlobs(root: string): Blobs["Service"] {
  const pathOf = (key: string) => {
    const hash = createHash("sha256").update(key).digest("hex");
    return join(root, hash.slice(0, 2), hash.slice(2));
  };
  const remove = (path: string) => certain(() => rm(path, { force: true }));
  return {
    put: Effect.fnUntraced(function* (key, bytes) {
      const path = pathOf(key);
      yield* certain(() => mkdir(dirname(path), { recursive: true }));
      // Written whole, then renamed: a reader or a crash never sees half a file.
      const temporary = `${path}.${randomUUID()}.tmp`;
      yield* write(temporary, bytes).pipe(
        Effect.andThen(certain(() => rename(temporary, path))),
        Effect.onError(() => remove(temporary)),
      );
    }),
    get: (key) =>
      attempt(() => readFile(pathOf(key))).pipe(
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.catchTag("LibraryFailed", ({ cause }) =>
          cause instanceof Error && "code" in cause && cause.code === "ENOENT"
            ? Effect.succeed(null)
            : Effect.die(cause),
        ),
      ),
    delete: (keys) =>
      Effect.forEach(keys, (key) => remove(pathOf(key)), { concurrency: 1, discard: true }),
  };
}

const write = (path: string, bytes: Uint8Array) =>
  Effect.acquireUseRelease(
    certain(() => open(path, "wx")),
    (file) =>
      Effect.andThen(
        certain(() => file.writeFile(bytes)),
        certain(() => file.sync()),
      ),
    (file) => certain(() => file.close()),
  );
