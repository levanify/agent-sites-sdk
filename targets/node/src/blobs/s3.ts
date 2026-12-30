import { readFile } from "node:fs/promises";
import type { Blobs } from "@agent-sites/core";
import { AwsClient } from "aws4fetch";

export interface S3Options {
  bucket: string;
  region: string;
  /** For anything that is not AWS: `https://<account>.r2.cloudflarestorage.com`, MinIO, ... */
  endpoint?: string;
  credentials: () => Promise<S3Credentials>;
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export function s3Blobs({ bucket, region, endpoint, credentials }: S3Options): Blobs {
  const base = endpoint
    ? `${endpoint.replace(/\/$/, "")}/${bucket}`
    : `https://${bucket}.s3.${region}.amazonaws.com`;
  async function send(method: string, key: string, body?: Uint8Array): Promise<Response> {
    const path = key.split("/").map(encodeURIComponent).join("/");
    // aws4fetch signs, and retries 429 and 5xx with backoff.
    const client = new AwsClient({ ...(await credentials()), region, service: "s3", retries: 4 });
    const response = await client.fetch(`${base}/${path}`, { method, body: body as BodyInit });
    if (response.ok || (response.status === 404 && method !== "PUT")) return response;
    const detail = (await response.text()).match(/<Code>(\w+)<\/Code>/)?.[1] ?? "";
    throw new Error(
      `S3 ${method} failed with ${response.status} ${detail}. Check bucket ${bucket}.`,
    );
  }
  return {
    async put(key, bytes) {
      await (await send("PUT", key, bytes)).body?.cancel();
    },
    async get(key) {
      const response = await send("GET", key);
      if (response.ok) return new Uint8Array(await response.arrayBuffer());
      const missingBucket = (await response.text()).includes("NoSuchBucket");
      if (missingBucket) throw new Error(`S3 bucket ${bucket} does not exist.`);
      return null;
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += 20)
        await Promise.all(
          keys.slice(i, i + 20).map(async (key) => (await send("DELETE", key)).body?.cancel()),
        );
    },
  };
}

const REFRESH_BEFORE_MS = 5 * 60_000;

/**
 * Keys from the environment, or the role of the ECS or Fargate task (also EKS Pod Identity), which
 * AWS hands out at a local address and replaces every few hours.
 */
export function awsCredentials(env: NodeJS.ProcessEnv): S3Options["credentials"] {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN } = env;
  if (AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY) {
    const fixed = {
      accessKeyId: AWS_ACCESS_KEY_ID,
      secretAccessKey: AWS_SECRET_ACCESS_KEY,
      ...(AWS_SESSION_TOKEN && { sessionToken: AWS_SESSION_TOKEN }),
    };
    return async () => fixed;
  }
  const url = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
    ? `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`
    : env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (!url)
    throw new Error(
      "BLOBS=s3 needs credentials: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or run as an ECS task with a task role.",
    );

  let current: { value: S3Credentials; expires: number } | undefined;
  let loading: Promise<S3Credentials> | undefined;
  const load = async () => {
    const tokenFile = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
    const token = tokenFile
      ? (await readFile(tokenFile, "utf8")).trim()
      : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const response = await fetch(url, {
      headers: token ? { authorization: token } : {},
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`AWS container credentials returned ${response.status}.`);
    const body = (await response.json()) as Record<string, string>;
    const value = {
      accessKeyId: body.AccessKeyId as string,
      secretAccessKey: body.SecretAccessKey as string,
      ...(body.Token && { sessionToken: body.Token }),
    };
    current = { value, expires: Date.parse(body.Expiration as string) };
    return value;
  };
  return async () => {
    if (current && current.expires - Date.now() > REFRESH_BEFORE_MS) return current.value;
    loading ??= load().finally(() => {
      loading = undefined;
    });
    try {
      return await loading;
    } catch (error) {
      // The endpoint is briefly down but the old keys still work.
      if (current && current.expires > Date.now()) return current.value;
      throw error;
    }
  };
}
