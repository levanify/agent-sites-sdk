import { execFileSync } from "node:child_process";
import { promises as dns } from "node:dns";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from "node:tls";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createOutbound, isPublicAddress } from "../src/outbound.ts";

/** A real TLS server on this machine, with a certificate for `source.test` only. */
let server: Server;
let port: number;
let handle: (request: IncomingMessage, response: ServerResponse) => void;
let connections = 0;

const outbound = createOutbound({ allowPrivateHostsForTests: ["source.test", "wrong.test"] });
const resolveTo = (...addresses: string[]) =>
  vi
    .spyOn(dns, "lookup")
    .mockResolvedValue(
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) as never,
    );
const get = (host = "source.test", init?: RequestInit) =>
  new Request(`https://${host}:${port}/a?b=1`, init);

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), "agent-sites-"));
  const [keyFile, certFile] = [join(folder, "key.pem"), join(folder, "cert.pem")];
  execFileSync(
    "openssl",
    `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=source.test -addext subjectAltName=DNS:source.test -keyout ${keyFile} -out ${certFile}`.split(
      " ",
    ),
    { stdio: "ignore" },
  );
  const [key, cert] = [readFileSync(keyFile, "utf8"), readFileSync(certFile, "utf8")];
  rmSync(folder, { recursive: true });
  setDefaultCACertificates([...getCACertificates("default"), cert]);
  server = createServer({ key, cert }, (request, response) => handle(request, response));
  server.on("connection", () => connections++);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

test.each([
  "0.0.0.0",
  "10.1.2.3",
  "100.100.100.200",
  "127.0.0.1",
  "168.63.129.16",
  "169.254.169.254",
  "172.31.255.255",
  "192.0.0.192",
  "192.0.2.1",
  "192.168.1.1",
  "198.18.0.1",
  "198.51.100.1",
  "203.0.113.1",
  "224.0.0.1",
  "255.255.255.255",
  "::",
  "::1",
  "::7f00:1",
  "::ffff:127.0.0.1",
  "::ffff:a9fe:a9fe",
  "64:ff9b::a9fe:a9fe",
  "64:ff9b::10.0.0.1",
  "64:ff9b:1::1",
  "100::1",
  "2001::1",
  "2001:db8::1",
  "2002:7f00:1::",
  "3fff::1",
  "fc00::1",
  "fd00:ec2::254",
  "fe80::1",
  "fe80::1%en0",
  "fec0::1",
  "ff02::1",
  "not an address",
])("%s is not public", (address) => {
  expect(isPublicAddress(address)).toBe(false);
});

test.each(["1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "64:ff9b::101:101"])(
  "%s is public",
  (address) => {
    expect(isPublicAddress(address)).toBe(true);
  },
);

test("a name is refused when any of its addresses is private, before connecting", async () => {
  const before = connections;
  for (const addresses of [["127.0.0.1"], ["1.1.1.1", "127.0.0.1"], ["::1"]]) {
    resolveTo(...addresses);
    await expect(outbound(get("rebind.test"))).rejects.toMatchObject({
      code: "upstream",
      message: expect.stringContaining("private or reserved"),
    });
  }
  expect(connections).toBe(before);
});

test("addresses written in the URL are checked too", async () => {
  await expect(outbound(new Request(`https://127.0.0.1:${port}/`))).rejects.toThrow("private");
  await expect(outbound(new Request(`https://[::1]:${port}/`))).rejects.toThrow("private");
  await expect(outbound(new Request("http://source.test/"))).rejects.toThrow("https");
});

test("the name is resolved once, and the request carries the right name", async () => {
  const lookup = resolveTo("127.0.0.1");
  let seen: unknown;
  handle = (request, response) => {
    seen = {
      sni: (request.socket as TLSSocket).servername,
      host: request.headers.host,
      url: request.url,
      key: request.headers["x-key"],
    };
    response.setHeader("set-cookie", ["a=1", "b=2"]);
    response.end("{}");
  };
  const response = await outbound(
    get("source.test", { headers: { host: "other.test", "x-key": "1" } }),
  );
  expect(await response.json()).toEqual({});
  expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  expect(seen).toEqual({
    sni: "source.test",
    host: `source.test:${port}`,
    url: "/a?b=1",
    key: "1",
  });
  expect(lookup).toHaveBeenCalledTimes(1);
});

test("a certificate for another name is refused", async () => {
  resolveTo("127.0.0.1");
  handle = (_, response) => response.end("{}");
  await expect(outbound(get("wrong.test"))).rejects.toMatchObject({
    code: "ERR_TLS_CERT_ALTNAME_INVALID",
  });
});

test("redirects are returned, not followed", async () => {
  resolveTo("127.0.0.1");
  let count = 0;
  handle = (_, response) => {
    count++;
    response.writeHead(302, { location: "https://source.test/next" }).end();
  };
  const response = await outbound(get());
  expect([response.status, response.headers.get("location")]).toEqual([
    302,
    "https://source.test/next",
  ]);
  expect(count).toBe(1);
});

test("compressed bodies are decoded; empty and odd statuses do not crash", async () => {
  resolveTo("127.0.0.1");
  for (const [encoding, compress] of [
    ["gzip", gzipSync],
    ["br", brotliCompressSync],
  ] as const) {
    handle = (_, response) => {
      response.setHeader("content-encoding", encoding);
      response.end(compress('{"a":1}'));
    };
    const response = await outbound(get());
    expect(await response.json()).toEqual({ a: 1 });
    expect(response.headers.has("content-encoding")).toBe(false);
  }
  handle = (_, response) => {
    response.setHeader("content-encoding", "gzip");
    response.end("not gzip");
  };
  await expect((await outbound(get())).text()).rejects.toThrow();
  handle = (_, response) => response.writeHead(204).end();
  expect((await outbound(get())).body).toBeNull();
  handle = (_, response) => response.writeHead(999).end();
  await expect(outbound(get())).rejects.toThrow();
});

test("the body streams, and cancelling or aborting closes the connection", async () => {
  resolveTo("127.0.0.1");
  for (const encoding of ["identity", "gzip"])
    for (const stop of ["cancel", "abort"]) {
      let closed = false;
      handle = (_, response) => {
        response.on("close", () => {
          closed = true;
        });
        response.setHeader("content-encoding", encoding);
        // Never ends.
        response.write(encoding === "gzip" ? gzipSync("first") : "first");
      };
      const controller = new AbortController();
      const response = await outbound(get("source.test", { signal: controller.signal }));
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
      if (stop === "cancel") await reader.cancel();
      else {
        controller.abort();
        await expect(reader.read()).rejects.toThrow();
      }
      await vi.waitFor(() => expect(closed).toBe(true));
    }
  handle = () => {};
  const waiting = outbound(get("source.test", { signal: AbortSignal.timeout(50) }));
  await expect(waiting).rejects.toThrow();
});

test("sends a body, and refuses private addresses for it too", async () => {
  resolveTo("127.0.0.1");
  handle = async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    response.end(JSON.stringify([request.method, Buffer.concat(parts).toString()]));
  };
  const post = (host: string) => get(host, { method: "POST", body: '{"a":"你好"}' });
  expect(await (await outbound(post("source.test"))).json()).toEqual(["POST", '{"a":"你好"}']);
  await expect(outbound(post("inside.test"))).rejects.toThrow("private or reserved");
  await expect(outbound(get("source.test", { method: "DELETE" }))).rejects.toThrow(
    "Only GET and POST",
  );
});
