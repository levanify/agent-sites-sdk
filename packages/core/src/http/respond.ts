/** Small pieces every route shares: pages, JSON, errors, redirects, cookies and body limits. */
import { html } from "hono/html";
import { SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Config } from "../ports.ts";

/** `address` is a slug or a connected domain. A domain has a dot, and never shows the draft. */
export function siteOrigin(config: Config, address: string, draft: boolean): string {
  const { protocol } = new URL(config.appOrigin);
  if (address.includes(".")) return `${protocol}//${address}`;
  return new URL(`${protocol}//${address}${draft ? "--draft" : ""}.${config.sitesHost}`).origin;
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

export async function page(content: PageContent): Promise<Response> {
  const { status, title, text, link, form, formTarget } = content;
  const body = await html`<!doctype html>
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

/** What the caller sees when a handler throws: JSON for programs, a page for people. */
export async function failure(request: Request, error: unknown, api: boolean): Promise<Response> {
  if (error instanceof SiteError) {
    const { status, code, message, details } = error;
    const wait = details.retryAfterSeconds;
    const headers: Record<string, string> = wait ? { "retry-after": String(wait) } : {};
    if (api) return json({ error: { ...details, code, message } }, status, headers);
    return page({ status, title: TITLES[status] ?? "That did not work", text: message });
  }
  const reference = newId("err");
  // Long path segments are tokens. Only the stack is logged, because database drivers hang row
  // values on the error object.
  const path = new URL(request.url).pathname.replace(/[^/]{30,}/g, "[hidden]");
  const detail = error instanceof Error ? (error.stack ?? error.message) : typeof error;
  console.error(`${reference} ${request.method} ${path}\n${detail}`);
  const message = `Something went wrong on the server. Try again, or give the server's owner this reference: ${reference}`;
  if (api) return json({ error: { code: "internal", message, reference } }, 500);
  return page({ status: 500, title: "Something went wrong", text: message });
}

/** The same request with a body that fails as soon as more than `maxBytes` have been read. */
export function limitBody(request: Request, maxBytes: number): Request {
  if (!request.body) return request;
  const tooLarge = () =>
    new SiteError(
      "limit",
      `The request body is larger than ${Math.floor(maxBytes / 1_048_576)} MB. Send less at a time.`,
    );
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge();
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
  return new Request(request.url, init);
}

/** Browsers always send Origin with a POST. A missing one is not a page of ours. */
export function requireSameOrigin(request: Request, origin: string): void {
  const site = request.headers.get("sec-fetch-site");
  if (request.headers.get("origin") !== origin || (site !== null && site !== "same-origin"))
    throw new SiteError("forbidden", "This request must come from a page on the same site.");
}

/** `__Host-` makes browsers refuse the cookie if a sibling site tries to set it. Needs https. */
export const cookieName = (config: Config, name: string) =>
  config.appOrigin.startsWith("https:") ? `__Host-${name}` : name;

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=") || null;
  }
  return null;
}

/** Without `maxAge` the cookie ends with the browser session. */
export function setCookie(config: Config, name: string, value: string, maxAge?: number): string {
  return [
    `${cookieName(config, name)}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    ...(config.appOrigin.startsWith("https:") ? ["Secure"] : []),
    ...(maxAge === undefined ? [] : [`Max-Age=${maxAge}`]),
  ].join("; ");
}
