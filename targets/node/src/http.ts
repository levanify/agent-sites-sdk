import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** As long as an upload link lasts: the 5 minutes of Node cut off a large site on a slow line. */
const REQUEST_MS = 15 * 60_000;
/**
 * Longer than a load balancer keeps an idle connection (240 s in infra/aws and on Azure). With the
 * 5 seconds of Node it now and then sends a request on one that we are closing, and answers 502.
 */
const IDLE_MS = 250_000;

export interface HttpOptions {
  /** Scheme people use to reach us: a proxy ends TLS, so the socket does not know it. */
  scheme: "http:" | "https:";
  /** Believe X-Forwarded-Proto and the last X-Forwarded-For. Only behind a proxy that sets them. */
  trustProxy: boolean;
}

/** A Node HTTP server in front of a `fetch` handler. Bodies stream in both directions. */
export function createHttpServer(
  handler: (request: Request) => Promise<Response>,
  options: HttpOptions,
): Server {
  const timeouts = { requestTimeout: REQUEST_MS, keepAliveTimeout: IDLE_MS };
  return createServer(timeouts, async (incoming, outgoing) => {
    try {
      const gone = new AbortController();
      outgoing.on("close", () => gone.abort());
      const request = toRequest(incoming, options, gone.signal);
      if (!request) {
        outgoing.writeHead(400, { "content-type": "text/plain" }).end("Bad request\n");
        return;
      }
      await send(await handler(request), incoming, outgoing);
    } catch (error) {
      // The visitor closed the page or the connection dropped: nobody is left to answer.
      if (outgoing.destroyed || incoming.destroyed) return;
      console.error(`${incoming.method} failed:`, error);
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500, { "content-type": "text/plain" }).end("Something went wrong\n");
    }
  });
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
  return new Request(url, {
    method,
    headers,
    signal,
    body: hasBody ? (Readable.toWeb(incoming) as ReadableStream) : null,
    duplex: "half",
  } as RequestInit);
}

async function send(response: Response, incoming: IncomingMessage, outgoing: ServerResponse) {
  outgoing.statusCode = response.status;
  for (const [name, value] of response.headers)
    if (name !== "set-cookie") outgoing.setHeader(name, value);
  const cookies = response.headers.getSetCookie();
  if (cookies.length) outgoing.setHeader("set-cookie", cookies);
  if (!response.body || incoming.method === "HEAD") {
    await response.body?.cancel();
    outgoing.end();
    return;
  }
  outgoing.flushHeaders();
  await pipeline(Readable.fromWeb(response.body as never), outgoing);
}
