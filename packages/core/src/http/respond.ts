/** Small pieces every route shares: pages, JSON, errors, redirects, cookies and body limits. */
import type { Respond } from "@agent-access/client/effect";
import type { Refusal } from "@agent-kit/product/effect";
import { type Cause, Effect, Result } from "effect";
import { html } from "hono/html";
import { isSiteError, refuse, type SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Config } from "../ports.ts";

/** What an answer needs of the settings. */
export type Origins = Pick<Config, "appOrigin" | "sitesHost">;

export function siteOrigin(config: Origins, slug: string, draft: boolean): string {
  const { protocol } = new URL(config.appOrigin);
  return new URL(`${protocol}//${slug}${draft ? "--draft" : ""}.${config.sitesHost}`).origin;
}

/**
 * A `return` value as a path on the origin it will be joined to, or "/" when it could mean anything
 * else. Browsers read `//host` and `/\host` as another host, and drop tabs and newlines first.
 */
export function returnPath(value: string | null): string {
  if (!value || value.length > 2_000) return "/";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we refuse
  return /^\/(?![/\\])[^\x00-\x1f\x7f]*$/.test(value) ? value : "/";
}

/** `to` is always a full URL, so a path can never be read as another host. */
export function redirect(to: string, headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: new URL(to).href,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      ...headers,
    },
  });
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

export interface PageContent {
  status: number;
  title: string;
  text: string;
  link?: { href: string; label: string };
  /** A form that posts back to the page's own address. */
  form?: { button: string; textarea?: { name: string; label: string } };
  /** Where the form may lead besides this origin; browsers check redirects after a post too. */
  formTarget?: string;
}

export function page(content: PageContent): Response {
  const { status, title, text, link, form, formTarget } = content;
  const body = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 1rem/1.6 system-ui, sans-serif;
  color: light-dark(#26251f, #e9e7e0); background: light-dark(#faf9f6, #1b1b19); }
main { box-sizing: border-box; width: 100%; max-width: 30rem; padding: 2rem 1.5rem; }
h1 { margin: 0 0 .5rem; font-size: 1.375rem; line-height: 1.3; }
p { margin: 0 0 1.25rem; overflow-wrap: anywhere; }
a { color: inherit; }
label { display: block; margin-bottom: .25rem; }
textarea { box-sizing: border-box; width: 100%; min-height: 7rem; margin-bottom: 1rem; padding: .5rem; font: inherit; }
button { min-height: 2.75rem; padding: 0 1.25rem; border: 0; border-radius: .5rem; font: inherit; cursor: pointer;
  color: light-dark(#fff, #1b1b19); background: light-dark(#26251f, #e9e7e0); }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${text}</p>
${link ? html`<p><a href="${link.href}">${link.label}</a></p>` : ""}
${
  form
    ? html`<form method="post">${
        form.textarea
          ? html`<label for="text">${form.textarea.label}</label><textarea id="text" name="${form.textarea.name}" maxlength="500" required></textarea>`
          : ""
      }<button>${form.button}</button></form>`
    : ""
}
</main>
</body>
</html>
`;
  return new Response(String(body), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    },
  });
}

export const notFoundPage = () =>
  page({ status: 404, title: "Page not found", text: "There is nothing at this address." });

export function methodNotAllowed(...allowed: string[]): Response {
  const allow = allowed.join(", ");
  return new Response(`Method not allowed. Use ${allow}.\n`, {
    status: 405,
    headers: { allow, "content-type": "text/plain; charset=utf-8" },
  });
}

const TITLES: Record<number, string> = {
  401: "Please sign in",
  403: "Not allowed",
  404: "Not found",
  413: "Too large",
  429: "Too often",
};

/** What the caller sees of a failure: JSON for programs, a page for people. */
function refused(refusal: Refusal, api: boolean): Response {
  const { status, code, message } = refusal;
  const details = isSiteError(refusal) ? refusal.details : {};
  if (!api) return page({ status, title: TITLES[status] ?? "That did not work", text: message });
  const wait = details.retryAfterSeconds;
  const headers: Record<string, string> = wait ? { "retry-after": String(wait) } : {};
  return json({ error: { ...details, code, message } }, status, headers);
}

/** What the caller sees of a mistake of ours, and what the log has of it. */
const broken = Effect.fnUntraced(function* (
  request: Request,
  cause: Cause.Cause<never>,
  api: boolean,
) {
  const reference = newId("err");
  // Long path segments are tokens.
  const path = new URL(request.url).pathname.replace(/[^/]{30,}/g, "[hidden]");
  yield* Effect.logError(`${reference} ${request.method} ${path}`, cause);
  const message = `Something went wrong on the server. Try again, or give the server's owner this reference: ${reference}`;
  if (api) return json({ error: { code: "internal", message, reference } }, 500);
  return page({ status: 500, title: "Something went wrong", text: message });
});

/** Always an answer, whatever the work ended with. */
export const answered = <R>(
  work: Effect.Effect<Response, Refusal | Respond, R>,
  request: Request,
  api: boolean,
): Effect.Effect<Response, never, R> =>
  work.pipe(
    Effect.catch((error) =>
      Effect.succeed("response" in error ? error.response : refused(error, api)),
    ),
    Effect.catchCause((cause) => broken(request, cause, api)),
  );

/** The same request with a body that fails as soon as more than `maxBytes` have been read. */
export function limitBody(request: Request, maxBytes: number): Result.Result<Request, SiteError> {
  if (!request.body) return Result.succeed(request);
  const tooLarge = () =>
    refuse(
      "limit",
      `The request body is larger than ${Math.floor(maxBytes / 1_048_576)} MB. Send less at a time.`,
    );
  if (Number(request.headers.get("content-length")) > maxBytes) return Result.fail(tooLarge());
  let seen = 0;
  const body = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) controller.error(tooLarge());
        else controller.enqueue(chunk);
      },
    }),
  );
  const init: RequestInit & { duplex: "half" } = {
    method: request.method,
    headers: request.headers,
    body,
    signal: request.signal,
    redirect: "manual",
    duplex: "half",
  };
  return Result.succeed(new Request(request.url, init));
}

/** Reads a body that `limitBody` may have limited. */
export const readBody = <A>(read: () => Promise<A>): Effect.Effect<A, SiteError> =>
  Effect.tryPromise({ try: read, catch: (error) => error }).pipe(
    Effect.catch((error) => (isSiteError(error) ? Effect.fail(error) : Effect.die(error))),
  );

export const bytesOf = (request: Request) =>
  Effect.map(
    readBody(() => request.arrayBuffer()),
    (bytes) => new Uint8Array(bytes),
  );

/** Browsers always send Origin with a POST. A missing one is not a page of ours. */
export function requireSameOrigin(
  request: Request,
  origin: string,
): Result.Result<void, SiteError> {
  const site = request.headers.get("sec-fetch-site");
  return request.headers.get("origin") !== origin || (site !== null && site !== "same-origin")
    ? Result.fail(refuse("forbidden", "This request must come from a page on the same site."))
    : Result.void;
}

/** `__Host-` makes browsers refuse the cookie if a sibling site tries to set it. Needs https. */
export const cookieName = (config: Origins, name: string) =>
  config.appOrigin.startsWith("https:") ? `__Host-${name}` : name;

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || null;
  }
  return null;
}

/** Without `maxAge` the cookie ends with the browser session. */
export function setCookie(config: Origins, name: string, value: string, maxAge?: number): string {
  return [
    `${cookieName(config, name)}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(config.appOrigin.startsWith("https:") ? ["Secure"] : []),
    ...(maxAge === undefined ? [] : [`Max-Age=${maxAge}`]),
  ].join("; ");
}
