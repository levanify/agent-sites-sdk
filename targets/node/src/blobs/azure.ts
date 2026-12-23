import type { Blobs } from "@agent-sites/core";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, RestError } from "@azure/storage-blob";

/** Signs in with a connection string, or as the machine's managed identity to an account URL. */
export type AzureAccount = { connectionString: string } | { accountUrl: string };

export async function azureBlobs(account: AzureAccount, containerName: string): Promise<Blobs> {
  const service =
    "connectionString" in account
      ? BlobServiceClient.fromConnectionString(account.connectionString)
      : new BlobServiceClient(account.accountUrl, new DefaultAzureCredential());
  const container = service.getContainerClient(containerName);
  await container.createIfNotExists();
  return {
    async put(key, bytes) {
      await container.getBlockBlobClient(key).uploadData(bytes);
    },
    async get(key) {
      try {
        return new Uint8Array(await container.getBlobClient(key).downloadToBuffer());
      } catch (error) {
        if (error instanceof RestError && error.statusCode === 404) return null;
        throw error;
      }
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += 20)
        await Promise.all(
          keys.slice(i, i + 20).map((key) => container.getBlobClient(key).deleteIfExists()),
        );
    },
  };
}
