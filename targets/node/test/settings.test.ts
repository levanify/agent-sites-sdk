import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { readSettings } from "../src/settings.ts";

const DATA_DIR = await mkdtemp(join(tmpdir(), "agent-sites-settings-"));
afterAll(() => rm(DATA_DIR, { recursive: true }));

const production = {
  NODE_ENV: "production",
  DATA_DIR,
  APP_ORIGIN: "https://sites.example.com",
  SITES_HOST: "example-sites.com",
  MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  OWNER_KEY: "0123456789abcdef01234567",
};

const access = {
  AGENT_ACCESS_URL: "https://access.example.com",
  AGENT_ACCESS_ID: "sites",
  AGENT_ACCESS_SECRET: "secret-of-sites",
};

test("with nothing set it runs on localhost, and keeps the keys it makes", async () => {
  const first = readSettings({ DATA_DIR });
  expect(first).toMatchObject({
    port: 8787,
    databaseUrl: undefined,
    blobs: { kind: "files" },
    showOwnerKey: true,
    config: { appOrigin: "http://localhost:8787", sitesHost: "localhost:8787" },
  });
  expect(readSettings({ DATA_DIR }).config).toEqual(first.config);
  expect(await readdir(DATA_DIR)).toEqual(["keys.json"]);
  expect(readSettings({ DATA_DIR, PORT: "9000" }).config.sitesHost).toBe("localhost:9000");
});

test("production accepts a complete configuration and never prints the owner key", () => {
  expect(readSettings(production)).toMatchObject({ showOwnerKey: false, trustProxy: false });
  expect(readSettings({ ...production, SITES_HOST: "sites.sites.example.com" })).toBeTruthy();
});

test.each([
  ["the app host itself", { SITES_HOST: "sites.example.com" }, /same as, or a parent of/],
  ["another port of the app host", { SITES_HOST: "sites.example.com:8443" }, /same as/],
  ["a parent of the app host", { SITES_HOST: "Example.com" }, /same as, or a parent of/],
  ["a URL instead of a host", { SITES_HOST: "https://example.com" }, /SITES_HOST must be only/],
  ["no sites host", { SITES_HOST: "" }, /Set SITES_HOST/],
  ["no app origin", { APP_ORIGIN: undefined }, /Set APP_ORIGIN/],
  ["an app origin with a path", { APP_ORIGIN: "https://a.example/app" }, /APP_ORIGIN must be only/],
  ["plain http", { APP_ORIGIN: "http://sites.example.com" }, /https/],
  ["no master key", { MASTER_KEY: "" }, /Set MASTER_KEY .*openssl/],
  ["a short master key", { MASTER_KEY: "c2hvcnQ=" }, /at least 32 random bytes/],
  ["no owner key", { OWNER_KEY: undefined }, /Set OWNER_KEY/],
  ["a guessable owner key", { OWNER_KEY: "admin" }, /at least 24/],
  ["half an identity provider", { OIDC_ISSUER: "https://login.example" }, /OIDC_CLIENT_ID/],
  ["S3 without a bucket", { BLOBS: "s3" }, /Set S3_BUCKET/],
  ["S3 without a region", { BLOBS: "s3", S3_BUCKET: "b" }, /Set S3_REGION/],
  ["Azure without an account", { BLOBS: "azure" }, /AZURE_STORAGE_ACCOUNT_URL/],
  ["unknown storage", { BLOBS: "gcs" }, /files, s3 or azure/],
  ["a bad port", { PORT: "80a" }, /PORT/],
  ["half of Agent Access", { AGENT_ACCESS_URL: "https://access.example" }, /AGENT_ACCESS_ID/],
  [
    "Agent Access over plain http",
    { ...access, AGENT_ACCESS_URL: "http://access.example" },
    /https/,
  ],
  [
    "two ways to sign in",
    { ...access, OIDC_ISSUER: "https://login.example" },
    /remove OIDC_ISSUER/,
  ],
])("production refuses %s and says what to set", (_, change, message) => {
  expect(() => readSettings({ ...production, ...change })).toThrow(message);
});

test("a public address is held to production rules even without NODE_ENV", () => {
  const { NODE_ENV: _, ...env } = production;
  expect(() => readSettings({ ...env, SITES_HOST: "example.com" })).toThrow(/parent of/);
  expect(readSettings(env).showOwnerKey).toBe(false);
});

test("with Agent Access there is no owner key, to set or to print", () => {
  const { config } = readSettings({ ...production, ...access, OWNER_KEY: undefined });
  expect(config).toMatchObject({ ownerKey: "", access: { url: access.AGENT_ACCESS_URL } });
  const local = { DATA_DIR, ...access, AGENT_ACCESS_URL: "http://localhost:8788" };
  expect(readSettings(local).showOwnerKey).toBe(false);
});
