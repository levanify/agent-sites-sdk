/** Where the files of sites are kept, and as whom. */
import type { Redacted } from "effect";

/** Signs in with a connection string, or as the machine's managed identity to an account URL. */
export type AzureAccount = { connectionString: Redacted.Redacted } | { accountUrl: string };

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

/** The address where AWS gives this task keys of a few hours. */
export interface S3Role {
  kind: "role";
  url: string;
  token: Redacted.Redacted | null;
  tokenFile: string | null;
}

export type S3Account = { kind: "keys"; keys: S3Credentials } | S3Role;
