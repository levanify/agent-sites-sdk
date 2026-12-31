/**
 * The rules for requests the host makes on behalf of a site. They hold on every cloud. The Node
 * driver adds a check of the address behind the name, which Cloudflare does not need or allow.
 */
import { LIMITS, parseJson } from "@agent-sites/format";
import { Effect, Result, Stream } from "effect";
import { refuse, type SiteError } from "../errors.ts";
import { discard } from "../library.ts";
import type { Config, Outbound } from "../ports.ts";

export interface SourceHeader {
  name: string;
  value: string;
  /** Contains a secret, so it is only ever sent to the source's own host. */
  secret: boolean;
}

const MAX_REDIRECTS = 3;
const PUBLIC_NAME = /^([a-z0-9_]([a-z0-9_-]*[a-z0-9_])?\.)+[a-z]([a-z0-9-]*[a-z0-9])$/;
const INTERNAL_NAME = /\.(local|internal|localhost)$/;
/** Set by the host. A site that chose `Host` could send a secret to another site on the same server. */
const RESERVED_HEADERS =
  /^(host|user-agent|connection|keep-alive|content-length|transfer-encoding|accept-encoding|te|trailer|upgrade|expect|proxy-.*)$/i;

const upstream = (message: string) => refuse("upstream", message);

/** Why a source may not send requests to this host, or null when it may. */
export function hostProblem(host: string, config: Config): string | null {
  if (host.length > 253 || !PUBLIC_NAME.test(host) || INTERNAL_NAME.test(host))
    return `"${host}" is not a public host name`;
  const app = new URL(config.appOrigin).hostname;
  const sites = new URL(`https://${config.sitesHost}`).hostname;
  if (host === app || host === sites || host.endsWith(`.${sites}`))
    return `"${host}" belongs to this server`;
  return null;
}

function checkUrl(url: URL, config: Config): Result.Result<void, SiteError> {
  const problem =
    url.protocol !== "https:"
      ? "the URL must start with https://"
      : url.username || url.password
        ? "the URL must not contain a user name or password; put them in a header with a secret"
        : url.port
          ? "only port 443 is allowed"
          : hostProblem(url.hostname, config);
  return problem
    ? Result.fail(upstream(`Cannot fetch from ${url.hostname}: ${problem}.`))
    : Result.void;
}

interface Input {
  url: string;
  headers: SourceHeader[];
}

/**
 * GET a URL and parse the response as JSON. Errors name the host, the status and the content type,
 * never headers or any part of the body.
 */
export const fetchJson = (
  outbound: Outbound["Service"],
  config: Config,
  input: Input,
): Effect.Effect<unknown, SiteError> =>
  Effect.scoped(
    Effect.gen(function* () {
      // Drops the connection when we stop before the end of the body.
      const { signal } = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (controller) => Effect.sync(() => controller.abort()),
      );
      return yield* exchange(outbound, config, input, signal);
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: LIMITS.sourceTimeoutMs,
      orElse: () =>
        Effect.fail(
          upstream(`No complete answer within ${LIMITS.sourceTimeoutMs / 1000} seconds.`),
        ),
    }),
  );

const exchange = Effect.fnUntraced(function* (
  outbound: Outbound["Service"],
  config: Config,
  input: Input,
  signal: AbortSignal,
) {
  let url = new URL(input.url);
  let headers = input.headers;
  for (let redirects = 0; ; redirects++) {
    yield* Effect.fromResult(checkUrl(url, config));
    const request = new Request(url, {
      headers: yield* Effect.fromResult(requestHeaders(headers)),
      redirect: "manual",
      signal,
    });
    const response: Response = yield* outbound.send(request).pipe(
      Effect.catchTag("NoAnswer", ({ code }) => {
        const detail = code && /^[A-Z0-9_]{1,60}$/.test(code) ? ` (${code})` : "";
        return Effect.fail(upstream(`Could not connect to ${url.hostname}${detail}.`));
      }),
    );
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location)
      return yield* readJson(response, url.hostname);

    if (redirects === MAX_REDIRECTS)
      return yield* upstream(`More than ${MAX_REDIRECTS} redirects.`);
    if (!URL.canParse(location, url))
      return yield* upstream(`${url.hostname} redirected to an address that is not a valid URL.`);
    yield* discard(response);
    const next = new URL(location, url);
    // Never restored, even if a later hop comes back to the first host.
    if (next.host !== url.host) headers = headers.filter((header) => !header.secret);
    url = next;
  }
});

function requestHeaders(headers: SourceHeader[]): Result.Result<Headers, SiteError> {
  const result = new Headers({ accept: "application/json" });
  for (const { name, value } of headers) {
    if (RESERVED_HEADERS.test(name))
      return Result.fail(
        upstream(`The header "${name}" is set by the server. Remove it from the source.`),
      );
    try {
      result.set(name, value);
    } catch {
      // The original error quotes the value.
      return Result.fail(
        upstream(`The header "${name}" contains characters that headers do not allow.`),
      );
    }
  }
  result.set("user-agent", "AgentSites/1");
  return Result.succeed(result);
}

const readJson = Effect.fnUntraced(function* (response: Response, host: string) {
  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? " Check the source's headers and secrets."
        : "";
    return yield* upstream(`${host} answered with status ${response.status}.${hint}`);
  }
  const text = new TextDecoder().decode(yield* readBody(response));
  return yield* Effect.fromResult(
    Result.mapError(parseJson(text), () => {
      // Not decided by the content type: many hosts serve .json files as text/plain.
      const type = /^[\w.+-]{1,60}\/[\w.+-]{1,60}/.exec(response.headers.get("content-type") ?? "");
      return upstream(`${host} did not return JSON (content type: ${type?.[0] ?? "none"}).`);
    }),
  );
});

const readBody = Effect.fnUntraced(function* ({ body }: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (body)
    yield* Stream.fromReadableStream({
      evaluate: () => body,
      onError: () => upstream("The connection was lost before the whole response arrived."),
    }).pipe(
      Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        chunks.push(chunk);
        return size > LIMITS.sourceResponseBytes
          ? Effect.fail(
              upstream(
                `The response is larger than ${LIMITS.sourceResponseBytes / 1024 / 1024} MB. Use a URL that returns less.`,
              ),
            )
          : Effect.void;
      }),
    );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});
