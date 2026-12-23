/**
 * The rules for requests the host makes on behalf of a site. They hold on every cloud. The Node
 * driver adds a check of the address behind the name, which Cloudflare does not need or allow.
 */
import { LIMITS } from "@agent-sites/format";
import { SiteError } from "../errors.ts";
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

const upstream = (message: string) => new SiteError("upstream", message);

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

function checkUrl(url: URL, config: Config): void {
  const problem =
    url.protocol !== "https:"
      ? "the URL must start with https://"
      : url.username || url.password
        ? "the URL must not contain a user name or password; put them in a header with a secret"
        : url.port
          ? "only port 443 is allowed"
          : hostProblem(url.hostname, config);
  if (problem) throw upstream(`Cannot fetch from ${url.hostname}: ${problem}.`);
}

/**
 * GET a URL and parse the response as JSON. Errors name the host, the status and the content type,
 * never headers or any part of the body.
 */
export async function fetchJson(
  outbound: Outbound,
  config: Config,
  input: { url: string; headers: SourceHeader[] },
): Promise<unknown> {
  const controller = new AbortController();
  const expired = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () =>
      reject(upstream(`No complete answer within ${LIMITS.sourceTimeoutMs / 1000} seconds.`)),
    ),
  );
  const timer = setTimeout(() => controller.abort(), LIMITS.sourceTimeoutMs);
  try {
    return await Promise.race([exchange(outbound, config, input, controller.signal), expired]);
  } finally {
    clearTimeout(timer);
    // Drops the connection when we stopped before the end of the body.
    controller.abort();
  }
}

async function exchange(
  outbound: Outbound,
  config: Config,
  input: { url: string; headers: SourceHeader[] },
  signal: AbortSignal,
): Promise<unknown> {
  let url = new URL(input.url);
  let headers = input.headers;
  for (let redirects = 0; ; redirects++) {
    checkUrl(url, config);
    const request = new Request(url, {
      headers: requestHeaders(headers),
      redirect: "manual",
      signal,
    });
    const response = await send(outbound, request, url.hostname);
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location)
      return readJson(response, url.hostname);

    if (redirects === MAX_REDIRECTS) throw upstream(`More than ${MAX_REDIRECTS} redirects.`);
    if (!URL.canParse(location, url))
      throw upstream(`${url.hostname} redirected to an address that is not a valid URL.`);
    await response.body?.cancel();
    const next = new URL(location, url);
    // Never restored, even if a later hop comes back to the first host.
    if (next.host !== url.host) headers = headers.filter((header) => !header.secret);
    url = next;
  }
}

function requestHeaders(headers: SourceHeader[]): Headers {
  const result = new Headers({ accept: "application/json" });
  for (const { name, value } of headers) {
    if (RESERVED_HEADERS.test(name))
      throw upstream(`The header "${name}" is set by the server. Remove it from the source.`);
    try {
      result.set(name, value);
    } catch {
      // The original error quotes the value.
      throw upstream(`The header "${name}" contains characters that headers do not allow.`);
    }
  }
  result.set("user-agent", "AgentSites/1");
  return result;
}

async function send(outbound: Outbound, request: Request, host: string): Promise<Response> {
  try {
    return await outbound(request);
  } catch (error) {
    if (error instanceof SiteError) throw error;
    const code = (error as { code?: unknown }).code;
    const detail = typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? ` (${code})` : "";
    throw upstream(`Could not connect to ${host}${detail}.`);
  }
}

async function readJson(response: Response, host: string): Promise<unknown> {
  if (!response.ok) {
    const hint =
      response.status === 401 || response.status === 403
        ? " Check the source's headers and secrets."
        : "";
    throw upstream(`${host} answered with status ${response.status}.${hint}`);
  }
  const text = new TextDecoder().decode(await readBody(response));
  try {
    return JSON.parse(text);
  } catch {
    // Not decided by the content type: many hosts serve .json files as text/plain.
    const type = /^[\w.+-]{1,60}\/[\w.+-]{1,60}/.exec(response.headers.get("content-type") ?? "");
    throw upstream(`${host} did not return JSON (content type: ${type?.[0] ?? "none"}).`);
  }
}

async function readBody(response: Response): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read().catch(() => {
      throw upstream("The connection was lost before the whole response arrived.");
    });
    if (done) break;
    size += value.byteLength;
    if (size > LIMITS.sourceResponseBytes)
      throw upstream(
        `The response is larger than ${LIMITS.sourceResponseBytes / 1024 / 1024} MB. Use a URL that returns less.`,
      );
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
