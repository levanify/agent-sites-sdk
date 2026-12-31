import type { Blobs } from "@agent-sites/core";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, RestError } from "@azure/storage-blob";
import { Effect, Redacted } from "effect";

/** Signs in with a connection string, or as the machine's managed identity to an account URL. */
export type AzureAccount = { connectionString: Redacted.Redacted } | { accountUrl: string };

export const azureBlobs = Effect.fnUntraced(function* (account: AzureAccount, name: string) {
  const service =
    "connectionString" in account
      ? BlobServiceClient.fromConnectionString(Redacted.value(account.connectionString))
      : new BlobServiceClient(account.accountUrl, new DefaultAzureCredential());
  const container = service.getContainerClient(name);
  yield* Effect.promise(() => container.createIfNotExists());
  const blobs: Blobs["Service"] = {
    put: (key, bytes) =>
      Effect.asVoid(Effect.promise(() => container.getBlockBlobClient(key).uploadData(bytes))),
    get: (key) =>
      Effect.tryPromise({
        try: () => container.getBlobClient(key).downloadToBuffer(),
        catch: (error) => error,
      }).pipe(
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.catch((error) =>
          error instanceof RestError && error.statusCode === 404
            ? Effect.succeed(null)
            : Effect.die(error),
        ),
      ),
    delete: (keys) =>
      Effect.forEach(
        keys,
        (key) => Effect.promise(() => container.getBlobClient(key).deleteIfExists()),
        { concurrency: 20, discard: true },
      ),
  };
  return blobs;
});
