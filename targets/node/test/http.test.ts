import { once } from "node:events";
import type { Server } from "node:http";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { open } from "@agent-sites/core/testing";
import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { type HttpOptions, serveHttp } from "../src/http.ts";

let close = async () => {};
let server: Server;
afterEach(() => close());

async function serve(
  handler: (request: Request) => Promise<Response>,
  options: Partial<HttpOptions> = {},
): Promise<number> {
  const running = await open(
    serveHttp((request) => Effect.promise(() => handler(request)), {
      ...{ port: 0, scheme: "http:", trustProxy: false },
      ...options,
    }),
  );
  ({ close } = running);
  ({ server } = running.value);
  return running.value.port;
}

/** What `fetch` would not send. */
async function raw(port: number, lines: string[]): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  socket.end(`${[...lines, "Connection: close"].join("\r\n")}\r\n\r\n`);
  let text = "";
  for await (const chunk of socket) text += chunk;
  return text;
}

const echoUrl = async (request: Request) =>
  new Response(`${request.url} from ${request.headers.get("x-forwarded-for")}`);

test("the address comes from the Host header, and cannot be bent by the path or the client", async () => {
  const port = await serve(echoUrl, { scheme: "https:" });
  const claims = [
    "X-Forwarded-Host: evil.example",
    "X-Forwarded-Proto: http",
    "X-Forwarded-For: 1.1.1.1",
  ];
  expect(
    await raw(port, ["GET //evil.example/a?b HTTP/1.1", "Host: Trip.Example.com", ...claims]),
  ).toMatch(/https:\/\/trip\.example\.com\/\/evil\.example\/a\?b from (::ffff:)?127\.0\.0\.1\r/);
  for (const [target, host] of [
    ["/", "me@evil.example"],
    ["/", "a.example/b"],
    ["/", ""],
    ["http://evil.example/", "a.example"],
    ["*", "a.example"],
  ])
    expect(await raw(port, [`GET ${target} HTTP/1.1`, `Host: ${host}`])).toMatch(/^HTTP\/1.1 400/);
});

test("behind a trusted proxy, its scheme and the address it saw are used, never its host", async () => {
  const port = await serve(echoUrl, { scheme: "https:", trustProxy: true });
  expect(
    await raw(port, [
      "GET / HTTP/1.1",
      "Host: a.example",
      "X-Forwarded-Host: evil.example",
      "X-Forwarded-Proto: http",
      "X-Forwarded-For: 6.6.6.6, 9.9.9.9",
    ]),
  ).toMatch(/http:\/\/a\.example\/ from 9\.9\.9\.9\r/);
});

test("each cookie keeps its own header", async () => {
  const port = await serve(async () => {
    const response = new Response("ok");
    response.headers.append("set-cookie", "a=1; Expires=Wed, 21 Oct 2027 07:28:00 GMT");
    response.headers.append("set-cookie", "b=2");
    return response;
  });
  const { headers } = await fetch(`http://127.0.0.1:${port}`);
  expect(headers.getSetCookie()).toEqual(["a=1; Expires=Wed, 21 Oct 2027 07:28:00 GMT", "b=2"]);
});

test("bodies stream both ways: the reply starts before the request has ended", async () => {
  const port = await serve(async (request) => new Response(request.body));
  let finish = () => {};
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("first"));
      finish = () => {
        controller.enqueue(new TextEncoder().encode("last"));
        controller.close();
      };
    },
  });
  const response = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    body,
    duplex: "half",
  } as RequestInit);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
  finish();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("last");
});

test("an upload may take as long as its link lasts, and a proxy hangs up before we do", async () => {
  const { headers } = await fetch(`http://127.0.0.1:${await serve(echoUrl)}`);
  expect(server.requestTimeout).toBeGreaterThanOrEqual(15 * 60_000);
  const [, seconds] = /^timeout=(\d+)$/.exec(headers.get("keep-alive") ?? "") ?? [];
  // 240 s is how long infra/aws and Azure Container Apps keep an idle connection.
  expect(Number(seconds)).toBeGreaterThan(240);
});

test("a refusal reaches someone who is still uploading", async () => {
  const port = await serve(async (request) => {
    const reader = (request.body as ReadableStream).getReader();
    await reader.read();
    await reader.cancel();
    return new Response("too large", { status: 413 });
  });
  const response = await fetch(`http://127.0.0.1:${port}`, {
    method: "PUT",
    body: new Uint8Array(30 * 1024 * 1024),
  });
  expect([response.status, await response.text()]).toEqual([413, "too large"]);
});

test("an endless body is not read on once there is an answer", async () => {
  const running = await open(
    serveHttp(() => Effect.sync(() => new Response(null, { status: 303 })), {
      ...{ port: 0, scheme: "http:", trustProxy: false },
    }),
  );
  ({ close } = running);
  const socket = connect(running.value.port, "127.0.0.1");
  socket.write("POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000000000\r\n\r\n");
  const sent = 30_000_000;
  socket.write(Buffer.alloc(sent));
  const [answer] = await once(socket, "data");
  expect(String(answer)).toMatch(/^HTTP\/1.1 303/);
  await sleep(500);
  expect(socket.writableLength).toBeGreaterThan(sent / 2);
  socket.destroy();
});

test("when the visitor leaves, the work stops", async () => {
  let cancelled = false;
  let aborted = false;
  const port = await serve(async (request) => {
    request.signal.addEventListener("abort", () => {
      aborted = true;
    });
    return new Response(
      new ReadableStream({
        async pull(controller) {
          controller.enqueue(new Uint8Array(1024));
          await sleep(5);
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  });
  const leave = new AbortController();
  await fetch(`http://127.0.0.1:${port}`, { signal: leave.signal });
  leave.abort();
  await vi.waitFor(() => expect([cancelled, aborted]).toEqual([true, true]));
});

test("a crash answers 500 and says nothing about why", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const port = await serve(async () => {
    throw new Error("password is hunter2");
  });
  const response = await fetch(`http://127.0.0.1:${port}/secret-token`);
  expect([response.status, await response.text()]).toEqual([500, "Something went wrong\n"]);
  // Transfer links carry their token in the path.
  expect(JSON.stringify(log.mock.calls)).not.toContain("secret-token");
  log.mockRestore();
});
