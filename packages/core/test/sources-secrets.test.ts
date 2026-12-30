import { expect, test } from "vitest";
import type { Actor } from "../src/contracts.ts";
import { all, sql } from "../src/db/sql.ts";
import { createSources } from "../src/sources/index.ts";
import {
  activity,
  agent,
  context,
  documents,
  editor,
  json,
  later,
  MINUTE,
  network,
  owner,
  ports,
  refresh,
  requests,
  site,
  snapshot,
  status,
  URL_A,
} from "./sources-support.ts";

const VALUE = 'k3y/with"quote$&';
const withSecret = {
  ...snapshot,
  headers: { Authorization: "Bearer {{secret:API_KEY}}", "X-A": "1" },
};
const setSecret = (input: object = {}, actor: Actor = owner) =>
  context.services.sources.setSecret(actor, "s1", {
    name: "API_KEY",
    host: "api.example.com",
    value: VALUE,
    ...input,
  });

test("a source waits for its secret, then runs on the next tick once it is entered", async () => {
  await site("s1", { feed: { ...withSecret, schedule: "0 0 1 1 *" } });
  await context.services.sources.runDue();
  const waiting = await status();
  expect(waiting.state).toBe("waiting");
  expect(waiting.message).toContain('"API_KEY"');
  expect(waiting.message).toContain("https://app.test.dev/sites/s1");
  expect(requests).toHaveLength(0);

  await setSecret({ value: ` ${VALUE}\n` });
  expect(await context.services.sources.runDue()).toBe(1);
  expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${VALUE}`);
  expect((await status()).state).toBe("ok");
});

test("only the owner, in person, manages secrets, and nothing gives a value back", async () => {
  await site("s1", { feed: withSecret });
  const { sources } = context.services;
  await expect(setSecret({}, agent(["read", "write"]))).rejects.toMatchObject({
    code: "forbidden",
  });
  await expect(setSecret({}, editor)).rejects.toMatchObject({ code: "not_found" });
  await expect(sources.listSecrets(agent(["read"]), "s1")).rejects.toMatchObject({
    code: "forbidden",
  });
  await setSecret();
  await expect(sources.deleteSecret(editor, "s1", "API_KEY")).rejects.toThrow();
  expect(await sources.listSecrets(owner, "s1")).toEqual([
    { name: "API_KEY", host: "api.example.com", createdAt: "2027-01-15T08:00:00.000Z" },
  ]);
  await sources.deleteSecret(owner, "s1", "API_KEY");
  await expect(sources.deleteSecret(owner, "s1", "API_KEY")).rejects.toMatchObject({
    code: "not_found",
  });
  expect((await refresh()).state).toBe("waiting");
  expect((await activity()).map((entry) => entry.action)).toEqual([
    "secret.saved",
    "secret.deleted",
    "source.refreshed",
  ]);
  expect(JSON.stringify(await activity())).not.toContain(VALUE.slice(0, 8));
});

test.each([
  { name: "lower" },
  { name: "1X" },
  { host: "https://api.example.com" },
  { host: "API.example.com" },
  { host: "localhost" },
  { host: "x.sites.test.dev" },
  { value: "short" },
  { value: "two\nlines of text" },
])("a secret with %j is refused", async (input) => {
  await site("s1", {});
  await expect(setSecret(input)).rejects.toMatchObject({ code: "invalid" });
});

test("a secret bound to another host is not sent", async () => {
  await site("s1", { feed: withSecret });
  await setSecret({ host: "example.com" });
  const result = await refresh();
  expect(result.state).toBe("failed");
  expect(result.message).toContain("may only be sent to example.com");
  expect(requests).toHaveLength(0);
});

test("a redirect to another host loses the secret for good, but keeps plain headers", async () => {
  await site("s1", { feed: withSecret });
  await setSecret();
  const hops = [URL_A, "https://cdn.example.com/x", "https://api.example.com/y"];
  network.respond = async () =>
    requests.length < hops.length
      ? new Response(null, { status: 302, headers: { location: hops[requests.length] as string } })
      : json(1);
  expect((await refresh()).state).toBe("ok");
  expect(
    requests.map((r) => [r.url, r.headers.get("authorization"), r.headers.get("x-a")]),
  ).toEqual([
    [hops[0], `Bearer ${VALUE}`, "1"],
    [hops[1], null, "1"],
    [hops[2], null, "1"],
  ]);
});

test("a secret that comes back is neither stored nor shown", async () => {
  await site("s1", { feed: withSecret });
  await setSecret({ value: "abcdefgh1234" });
  network.respond = async (request) =>
    json({ echo: { [request.headers.get("authorization") ?? ""]: 1 } });
  const body = await refresh();
  expect(body.state).toBe("failed");
  expect(body.message).toContain("contains the secret");
  expect(await documents()).toEqual([]);

  later(MINUTE);
  network.respond = async () =>
    new Response(null, { status: 302, headers: { location: "https://ABCDEFGH1234.local/" } });
  const redirected = await refresh();
  expect(redirected.state).toBe("failed");
  expect(redirected.message.toLowerCase()).not.toContain("abcdefgh1234");
});

// Its base64 has both + and / at every alignment, so that base64url differs.
const AWKWARD = 'sk-live-"q\\+/ ???~~~100%41b';
const inUrl = (text: string) => encodeURIComponent(text);
const toUrlSafe = (base64: string) =>
  base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unicodeEscaped = (text: string) =>
  text.replace(/[^a-z]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
const ECHOES: Record<string, (secret: string) => unknown> = {
  "as it is": (secret) => secret,
  "in upper case": (secret) => secret.toUpperCase(),
  "in a URL": inUrl,
  "in a URL with lower-case escapes": (secret) =>
    inUrl(secret).replace(/%../g, (x) => x.toLowerCase()),
  "in a form": (secret) => new URLSearchParams({ secret }).toString(),
  "in base64": (secret) => btoa(secret),
  "in base64, one byte in": (secret) => btoa(`:${secret}:x`),
  "in base64, two bytes in": (secret) => btoa(`u:${secret}:x`),
  "in base64url": (secret) => toUrlSafe(btoa(secret)),
  "in base64url, one byte in": (secret) => toUrlSafe(btoa(`:${secret}:x`)),
  "in base64url, two bytes in": (secret) => toUrlSafe(btoa(`u:${secret}:x`)),
  "in base64 in a URL": (secret) => inUrl(btoa(secret)),
  "in base64 with line breaks": (secret) => btoa(secret).replace(/.{10}/g, "$&\r\n"),
  "in JSON in a string": (secret) => JSON.stringify({ secret }),
  "in JSON in JSON in a string": (secret) => JSON.stringify(JSON.stringify({ secret })),
  "in JSON with escaped slashes": (secret) => JSON.stringify({ secret }).replaceAll("/", "\\/"),
  "in JSON with unicode escapes": (secret) => `{"secret":"${unicodeEscaped(secret)}"}`,
  "as a key": (secret) => ({ [secret]: 1 }),
};
test.each(Object.keys(ECHOES))("a secret that comes back %s is not stored", async (form) => {
  await site("s1", { feed: withSecret });
  await setSecret({ value: AWKWARD });
  network.respond = async () => json({ echo: ECHOES[form]?.(AWKWARD) });
  expect(await refresh()).toMatchObject({
    state: "failed",
    message: expect.stringContaining("contains the secret"),
  });
  expect(await documents()).toEqual([]);
});

test("a response that only resembles the secret is stored", async () => {
  await site("s1", { feed: withSecret });
  await setSecret({ value: AWKWARD });
  const part = AWKWARD.slice(0, -1);
  network.respond = async () => json([part, btoa(part), inUrl(part), "%zz \\u00", "+/\\"]);
  expect((await refresh()).state).toBe("ok");
});

test("looking for secrets takes time in proportion to the response, whatever the text", async () => {
  const names = ["A", "B", "C", "D"];
  const secret = (i: number) => `${"a".repeat(2_000)}b${"a".repeat(1_903 - i)}`;
  const headers = Object.fromEntries(names.map((name) => [name, `{{secret:${name}}}`]));
  await site("s1", { feed: { ...snapshot, headers } });
  for (const [i, name] of names.entries()) await setSecret({ name, value: secret(i) });
  // Only the last secret is in it, at the very end.
  network.respond = async () => json(`${"a".repeat(5_000_000)}b${"a".repeat(1_900)}`);
  expect((await refresh()).message).toContain("contains the secret");
}, 10_000);

test("secrets are encrypted for one site, name, host and master key", async () => {
  await site("s1", { feed: withSecret, copy: { ...snapshot, headers: { A: "{{secret:COPY}}" } } });
  await setSecret();
  const stored = () =>
    all<{ ciphertext: string }>(ports.control, sql`SELECT ciphertext FROM secrets`);
  const [first] = await stored();
  expect(first?.ciphertext).toMatch(/^v1\./);
  expect(first?.ciphertext).not.toContain(btoa(VALUE).slice(0, 12));
  await setSecret();
  expect((await stored())[0]).not.toEqual(first);

  // Someone with database access moves the row to another name.
  await ports.control.batch([
    sql`INSERT INTO secrets (site_id, name, host, ciphertext, created_at)
        SELECT site_id, 'COPY', host, ciphertext, created_at FROM secrets`,
  ]);
  expect((await refresh("copy")).message).toContain("can no longer be read");

  const other = createSources({
    ...context,
    config: { ...context.config, masterKey: btoa("another master key of 32 bytes!!") },
  });
  expect((await other.refresh(owner, "s1", "feed")).message).toContain("can no longer be read");
  expect(requests).toHaveLength(0);
});
