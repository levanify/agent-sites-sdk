import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { providerOf } from "@agent-sites/core";
import { conformance } from "@agent-sites/core/testing";
import { ConfigProvider, Effect, Redacted } from "effect";
import { expect, test } from "vitest";
import { azureBlobs } from "../src/blobs/azure.ts";
import { awsCredentials, s3Blobs } from "../src/blobs/s3.ts";
import { readS3Account } from "../src/settings.ts";
import { createBucket, needs, s3Keys, sqliteHarness } from "./support.ts";

const endpoint = needs("TEST_S3_ENDPOINT", "S3");
if (endpoint) {
  const options = { region: "us-east-1", endpoint };
  const keys = (secret: string) =>
    Effect.succeed({ accessKeyId: s3Keys.accessKeyId, secretAccessKey: Redacted.make(secret) });
  const right = keys(s3Keys.secretAccessKey);
  const read = (bucket: string, credentials = right) =>
    Effect.runPromise(s3Blobs({ ...options, bucket }, credentials).get("a"));
  conformance("S3", async () => {
    await createBucket(endpoint, "conformance");
    return sqliteHarness(s3Blobs({ ...options, bucket: "conformance" }, right));
  });

  test("a missing bucket or a wrong key is an error, not a missing blob", async () => {
    await expect(read("absent")).rejects.toThrow(/bucket/i);
    await expect(read("conformance", keys("wrong"))).rejects.toThrow(/403/);
  });
}

const azurite = needs("TEST_AZURE_CONNECTION_STRING", "Azure Blob Storage");
if (azurite)
  conformance("Azure Blob Storage", async () =>
    sqliteHarness(
      await Effect.runPromise(
        azureBlobs({ connectionString: Redacted.make(azurite) }, "conformance"),
      ),
    ),
  );

test("the role of an ECS task is fetched once, reused, and replaced before it expires", async () => {
  let served = 0;
  let lifetimeMs = 60 * 60_000;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "task-token") {
      response.writeHead(403).end();
      return;
    }
    served++;
    response.end(
      JSON.stringify({
        AccessKeyId: `key${served}`,
        SecretAccessKey: "secret",
        Token: "session",
        Expiration: new Date(Date.now() + lifetimeMs).toISOString(),
      }),
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const env = {
    AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${port}/role`,
    AWS_CONTAINER_AUTHORIZATION_TOKEN: "task-token",
  };
  const credentialsFrom = async (from: Record<string, string>) => {
    const reading = Effect.flatMap(readS3Account, awsCredentials).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, providerOf(from)),
    );
    const credentials = await Effect.runPromise(reading);
    return async () => {
      const { sessionToken, ...found } = await Effect.runPromise(credentials);
      return { ...found, sessionToken: sessionToken && Redacted.value(sessionToken) };
    };
  };
  try {
    const lasting = await credentialsFrom(env);
    const first = await Promise.all([lasting(), lasting()]);
    expect(first.map((c) => c.accessKeyId)).toEqual(["key1", "key1"]);
    expect(await lasting()).toMatchObject({ accessKeyId: "key1", sessionToken: "session" });

    lifetimeMs = 60_000;
    const expiring = await credentialsFrom(env);
    expect((await expiring()).accessKeyId).toBe("key2");
    expect((await expiring()).accessKeyId).toBe("key3");
    server.close();
    server.closeAllConnections();
    // Still valid for a minute, so an unreachable endpoint does not stop the server yet.
    expect((await expiring()).accessKeyId).toBe("key3");
  } finally {
    server.close();
  }
  await expect(credentialsFrom({})).rejects.toThrow(/task role/);
});
