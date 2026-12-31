import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { People } from "@agent-access/client/effect";
import type { Env } from "@agent-sites/core";
import { Effect, Redacted } from "effect";
import { afterAll, expect, test } from "vitest";
import * as settings from "../src/settings.ts";

/** As the server reads them, with who the people are, and what is secret as text. */
const readSettings = (env: Env) =>
  Effect.gen(function* () {
    const { config, people, madeOwnerKey, ...rest } = yield* settings.readSettings(env);
    const { kind } = yield* Effect.provide(People, people);
    return {
      ...rest,
      config: { ...config, masterKey: Redacted.value(config.masterKey) },
      madeOwnerKey: madeOwnerKey && Redacted.value(madeOwnerKey),
      people: { kind },
    };
  }).pipe(Effect.runSync);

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
  AGENT_ACCESS_SECRET: "secret-for-this-test-only-0123456789",
};

test("with nothing set it runs on localhost, and keeps the keys it makes", async () => {
  const first = readSettings({ DATA_DIR });
  expect(first).toMatchObject({
    port: 8787,
    blobs: { kind: "files" },
    madeOwnerKey: expect.stringMatching(/^[0-9a-f]{48}$/),
    people: { kind: "me" },
    config: { appOrigin: "http://localhost:8787", sitesHost: "localhost:8787" },
  });
  expect(first.databaseUrl).toBeNull();
  const { config, madeOwnerKey } = readSettings({ DATA_DIR });
  expect({ config, madeOwnerKey }).toEqual({
    config: first.config,
    madeOwnerKey: first.madeOwnerKey,
  });
  expect(await readdir(DATA_DIR)).toEqual(["keys.json"]);
  expect(readSettings({ DATA_DIR, PORT: "9000" }).config.sitesHost).toBe("localhost:9000");
});

test("with Agent Access set, this machine needs no owner key and makes none", () => {
  expect(readSettings({ DATA_DIR, ...access })).toMatchObject({
    madeOwnerKey: null,
    people: { kind: "access" },
  });
});

test("production accepts a complete configuration and never prints an owner key", () => {
  expect(readSettings(production)).toMatchObject({ madeOwnerKey: null, trustProxy: false });
  expect(readSettings({ ...production, SITES_HOST: "sites.sites.example.com" })).toBeTruthy();
  expect(readSettings({ ...production, DATABASE_POOL: "8" }).databasePool).toBe(8);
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
  ["nobody to ask who people are", { OWNER_KEY: undefined }, /Set OWNER_KEY.*AGENT_ACCESS/],
  ["a guessable owner key", { OWNER_KEY: "admin" }, /at least 16/],
  [
    "half an Agent Access",
    { OWNER_KEY: undefined, AGENT_ACCESS_URL: "https://access.example.com" },
    /AGENT_ACCESS_ID/,
  ],
  [
    "two answers to who people are",
    { ...access, OWNER_KEY: "0123456789abcdef01234567" },
    /only one/,
  ],
  ["S3 without a bucket", { BLOBS: "s3" }, /Set S3_BUCKET/],
  ["S3 without a region", { BLOBS: "s3", S3_BUCKET: "b" }, /Set S3_REGION/],
  ["Azure without an account", { BLOBS: "azure" }, /AZURE_STORAGE_ACCOUNT_URL/],
  ["unknown storage", { BLOBS: "gcs" }, /files, s3 or azure/],
  ["a bad port", { PORT: "80a" }, /PORT/],
  ["a pool of no connections", { DATABASE_POOL: "0" }, /DATABASE_POOL/],
  ["a pool that is no number", { DATABASE_POOL: "many" }, /DATABASE_POOL/],
])("production refuses %s and says what to set", (_, change, message) => {
  expect(() => readSettings({ ...production, ...change })).toThrow(message);
});

test("a setting of only spaces is a mistake, and other spaces stay where they are", async () => {
  // On this machine the server would otherwise start with a key of its own, and read no secret again.
  const folder = join(DATA_DIR, "blank");
  const { MASTER_KEY, OWNER_KEY } = production;
  expect(() => readSettings({ DATA_DIR: folder, OWNER_KEY, MASTER_KEY: " " })).toThrow(
    /Set MASTER_KEY/,
  );
  expect(() => readSettings({ DATA_DIR: folder, MASTER_KEY, APP_ORIGIN: " " })).toThrow(
    /Set APP_ORIGIN/,
  );
  expect(() => readSettings({ ...production, PORT: " " })).toThrow(/PORT/);
  expect(() => readSettings({ ...production, DATABASE_POOL: " " })).toThrow(/DATABASE_POOL/);
  expect(() => readSettings({ ...production, OWNER_KEY: " " })).toThrow(/owner key/);
  expect(() =>
    readSettings({ ...production, BLOBS: "s3", S3_BUCKET: "b", S3_REGION: " ", AWS_REGION: "x" }),
  ).toThrow(/Set S3_REGION/);
  // Another name is another folder: the data must be found where it was.
  expect(readSettings({ DATA_DIR: `${folder} ` }).dataDir).toBe(`${folder} `);
  expect(readSettings({ ...production, MASTER_KEY: ` ${MASTER_KEY}\n` }).config.masterKey).toBe(
    MASTER_KEY,
  );
});

test("a public address is held to production rules even without NODE_ENV", () => {
  const { NODE_ENV: _, ...env } = production;
  expect(() => readSettings({ ...env, SITES_HOST: "example.com" })).toThrow(/parent of/);
  expect(readSettings(env).madeOwnerKey).toBeNull();
  expect(() => readSettings({ ...env, OWNER_KEY: "" })).toThrow(/OWNER_KEY/);
});
