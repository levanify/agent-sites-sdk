import { SiteError } from "../errors.ts";

/** Enough for any form, registration or client metadata document we accept. */
const MAX_BODY = 64 * 1024;

/** Read a body we have no reason to trust, without letting its sender decide how much. */
export async function readText(source: Request | Response, limit = MAX_BODY): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of source.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new SiteError("limit", `The body is larger than ${limit} bytes.`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** Every form on our pages is read through this, so none can skip the same-origin check. */
export async function readForm(request: Request, appOrigin: string): Promise<URLSearchParams> {
  if (request.headers.get("origin") !== appOrigin)
    throw new SiteError(
      "forbidden",
      "This form was not sent from this server's own page. Open the page again and retry.",
    );
  return new URLSearchParams(await readText(request));
}

/**
 * Where to go after signing in. Always an absolute URL on our own origin: a path such as `/.//evil`
 * is harmless as part of one, but would leave the origin if sent as a relative `Location`.
 */
export function returnUrl(path: string | null | undefined, appOrigin: string): string {
  if (path?.startsWith("/") && URL.canParse(path, appOrigin)) {
    const url = new URL(path, appOrigin);
    if (url.origin === appOrigin) return url.href;
  }
  return `${appOrigin}/`;
}

export function redirect(location: string, headers: HeadersInit = {}): Response {
  const response = new Response(null, { status: 303, headers });
  response.headers.set("Location", location);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
