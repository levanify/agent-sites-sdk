/**
 * Requests on one Worker that have just started, or that go away. In workerd a request may not wait
 * for the work of another one: it hangs, and is ended with "code had hung".
 */
import { get } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestHarness, unstable_readConfig } from "wrangler";

const APP = "http://sites.localhost";
const OWNER_KEY = "an-owner-key-for-this-test-only";
let server: ReturnType<typeof createTestHarness>;
let port: string;

beforeAll(async () => {
  const { compatibility_date, compatibility_flags, durable_objects, migrations } =
    unstable_readConfig({ config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)) });
  server = createTestHarness({
    workers: [
      {
        config: {
          name: "sites",
          main: fileURLToPath(new URL("../src/index.ts", import.meta.url)),
          ...{ compatibility_date, compatibility_flags, durable_objects, migrations },
          d1_databases: [{ binding: "DB", database_id: "DB" }],
          r2_buckets: [{ binding: "BLOBS", bucket_name: "blobs" }],
          vars: {
            ...{ APP_ORIGIN: APP, SITES_HOST: "pages.localhost", OWNER_KEY },
            MASTER_KEY: btoa("a master key for this test only!"),
          },
        },
      },
    ],
  });
  port = (await server.listen()).url.port;
}, 60_000);
afterAll(() => server.close());

const signIn = async () => {
  const response = await server.fetch(`${APP}/access/signin`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: APP },
    body: new URLSearchParams({ key: OWNER_KEY, return: "/" }),
  });
  expect(response.status).toBe(303);
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
};

test("many requests at once to a Worker that has just started are all answered", async () => {
  const answers = await Promise.all(Array.from({ length: 12 }, signIn));
  const cookie = answers[0] ?? "";
  const pages = await Promise.all(
    Array.from({ length: 12 }, async () => {
      const page = await server.fetch(`${APP}/`, { headers: { cookie } });
      return [page.status, (await page.text()).includes("Sign out")];
    }),
  );
  expect(pages).toEqual(pages.map(() => [200, true]));
});

test("requests that are given up leave the others and the next ones alone", async () => {
  const cookie = await signIn();
  const leave = async () => {
    const headers = { cookie, host: new URL(APP).host };
    const request = get({ host: "127.0.0.1", port, path: "/", headers });
    request.on("error", () => {});
    await sleep(3);
    request.destroy();
  };
  await Promise.all(Array.from({ length: 10 }, leave));
  const page = await server.fetch(`${APP}/`, { headers: { cookie } });
  expect(await page.text()).toContain("Sign out");
  const said = server.getLogs().filter(({ message }) => /hung|cancel|Error/i.test(message));
  expect(said).toEqual([]);
});
