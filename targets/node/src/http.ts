import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebStream } from "node:stream/web";
import { certain, discard } from "@agent-sites/core";
import { Effect, FiberSet } from "effect";

/** As long as an upload link lasts: the 5 minutes of Node cut off a large site on a slow line. */
const REQUEST_MS = 15 * 60_000;
/**
 * Longer than a load balancer keeps an idle connection (240 s in infra/aws and on Azure). With the
 * 5 seconds of Node it now and then sends a request on one that we are closing, and answers 502.
 */
const IDLE_MS = 250_000;

/** The other half of a request may never come, and Docker kills a container ten seconds after asking it to stop. */
const PATIENCE_MS = 3_000;

export interface HttpOptions {
  port: number;
  /** Scheme people use to reach us: a proxy ends TLS, so the socket does not know it. */
  scheme: "http:" | "https:";
  /** Believe X-Forwarded-Proto and the last X-Forwarded-For. Only behind a proxy that sets them. */
  trustProxy: boolean;
}

/**
 * A Node HTTP server in front of `handler`, until the scope closes. Bodies stream in both
 * directions. The work for somebody who leaves goes on, so that a change is never half made.
 */
export const serveHttp = Effect.fnUntraced(function* <R>(
  handler: (request: Request) => Effect.Effect<Response, never, R>,
  options: HttpOptions,
) {
  const run = yield* FiberSet.makeRuntime<R>();
  const timeouts = { requestTimeout: REQUEST_MS, keepAliveTimeout: IDLE_MS };
  const server = createServer(timeouts, (incoming, outgoing) => {
    run(answer(handler, options, incoming, outgoing));
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.once("error", (error) => resume(Effect.die(error)));
      server.listen(options.port, () => resume(Effect.void));
    }),
    () => close(server),
  );
  return { port: (server.address() as AddressInfo).port, server };
});

/** Stops accepting, and waits for the requests under way. */
const close = Effect.fnUntraced(function* (server: Server) {
  // Otherwise a connection that has just been answered stays open for minutes, and so do we.
  server.keepAliveTimeout = 1;
  yield* Effect.sleep(PATIENCE_MS).pipe(
    Effect.andThen(Effect.sync(() => server.closeAllConnections())),
    Effect.interruptible,
    Effect.forkScoped,
  );
  yield* Effect.callback<void>((resume) => {
    server.close(() => resume(Effect.void));
  });
}, Effect.scoped);

const answer = <R>(
  handler: (request: Request) => Effect.Effect<Response, never, R>,
  options: HttpOptions,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
) =>
  Effect.gen(function* () {
    const request = toRequest(incoming, options, untilGone(outgoing));
    if (!request) {
      outgoing.writeHead(400, { "content-type": "text/plain" }).end("Bad request\n");
      return;
    }
    const response = yield* handler(request);
    yield* send(response, incoming, outgoing);
  }).pipe(
    Effect.catchCause((cause) => {
      // The visitor closed the page or the connection dropped: nobody is left to answer.
      if (outgoing.destroyed || incoming.destroyed) return Effect.void;
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500, { "content-type": "text/plain" }).end("Something went wrong\n");
      return Effect.logError(`${incoming.method} failed:`, cause);
    }),
  );

/** Tells the work for a visitor that they have left. */
function untilGone(outgoing: ServerResponse): AbortSignal {
  const gone = new AbortController();
  outgoing.on("close", () => gone.abort());
  return gone.signal;
}

/** Null when the address is not one a browser or proxy would send. */
function toRequest(
  incoming: IncomingMessage,
  { scheme, trustProxy }: HttpOptions,
  signal: AbortSignal,
): Request | null {
  const { method = "GET", url: path = "", headers: received } = incoming;
  const host = received.host ?? "";
  // Joined as text, so check both parts: "//evil.example" or "me@evil.example" would change the host.
  if (
    !path.startsWith("/") ||
    !/^[a-z0-9._-]+(:\d{1,5})?$|^\[[0-9a-f:.]+\](:\d{1,5})?$/i.test(host)
  )
    return null;
  const proto = trustProxy ? received["x-forwarded-proto"] : undefined;
  const url = `${proto === "http" || proto === "https" ? `${proto}:` : scheme}//${host}${path}`;
  if (!URL.canParse(url) || method === "TRACE" || method === "CONNECT") return null;

  const headers = new Headers();
  for (const [name, values] of Object.entries(incoming.headersDistinct))
    for (const value of values ?? []) headers.append(name, value);
  // One address we can vouch for, whatever the client claimed.
  const forwarded = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  headers.set(
    "x-forwarded-for",
    (trustProxy && forwarded) || (incoming.socket.remoteAddress ?? ""),
  );

  const hasBody = method !== "GET" && method !== "HEAD";
  // Marks the body as being read. Otherwise Node reads and drops the rest of it, however long it is,
  // when we answer before anybody has begun.
  if (hasBody) incoming.read(0);
  return new Request(url, {
    method,
    headers,
    signal,
    body: hasBody ? (Readable.toWeb(incoming) as ReadableStream) : null,
    duplex: "half",
  } as RequestInit);
}

const send = Effect.fnUntraced(function* (
  response: Response,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
) {
  outgoing.statusCode = response.status;
  for (const [name, value] of response.headers)
    if (name !== "set-cookie") outgoing.setHeader(name, value);
  const cookies = response.headers.getSetCookie();
  if (cookies.length) outgoing.setHeader("set-cookie", cookies);
  const { body } = response;
  if (!body || incoming.method === "HEAD") {
    yield* discard(response);
    outgoing.end();
    return;
  }
  outgoing.flushHeaders();
  yield* certain(() => pipeline(Readable.fromWeb(body as WebStream), outgoing));
});
