import { attempt, type Blobs, certain } from "@agent-sites/core";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, RestError } from "@azure/storage-blob";
import { Effect, Redacted } from "effect";
import type { AzureAccount } from "./accounts.ts";

export const azureBlobs = Effect.fnUntraced(function* (account: AzureAccount, name: string) {
  const service =
    "connectionString" in account
      ? BlobServiceClient.fromConnectionString(Redacted.value(account.connectionString))
      : new BlobServiceClient(account.accountUrl, new DefaultAzureCredential());
  const container = service.getContainerClient(name);
  yield* certain(() => container.createIfNotExists());
  const blobs: Blobs["Service"] = {
    put: (key, bytes) =>
      Effect.asVoid(certain(() => container.getBlockBlobClient(key).uploadData(bytes))),
    get: (key) =>
      attempt(() => container.getBlobClient(key).downloadToBuffer()).pipe(
        Effect.map((bytes) => new Uint8Array(bytes)),
        Effect.catchTag("LibraryFailed", ({ cause }) =>
          cause instanceof RestError && cause.statusCode === 404
            ? Effect.succeed(null)
            : Effect.die(cause),
        ),
      ),
    delete: (keys) =>
      Effect.forEach(keys, (key) => certain(() => container.getBlobClient(key).deleteIfExists()), {
        concurrency: 20,
        discard: true,
      }),
  };
  return blobs;
});
