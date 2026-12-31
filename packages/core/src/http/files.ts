/** Turns a path into a file of one version, and a file into a response. */
import { MANIFEST_PATH } from "@agent-sites/format";
import { Effect } from "effect";
import type { Answer, FileEntry, Version } from "../contracts.ts";

const TYPES = new Map(
  Object.entries({
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    map: "application/json; charset=utf-8",
    geojson: "application/geo+json; charset=utf-8",
    webmanifest: "application/manifest+json; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    xml: "application/xml; charset=utf-8",
    vtt: "text/vtt; charset=utf-8",
    svg: "image/svg+xml; charset=utf-8",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    ogg: "audio/ogg",
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    pdf: "application/pdf",
    wasm: "application/wasm",
    glb: "model/gltf-binary",
    gltf: "model/gltf+json",
  }),
);

export const typeOf = (path: string) =>
  TYPES.get(/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "");

export interface FoundFile {
  path: string;
  entry: FileEntry;
  /** Found as `a/index.html`, whose relative links only work from `/a/`. */
  isFolder: boolean;
}

/** `/a` tries `a`, `a.html`, `a/index.html`, then the manifest's fallback. `/a/` the folder first. */
export function findFile(version: Version, pathname: string): FoundFile | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname).slice(1).replace(/\/$/, "");
  } catch {
    return null;
  }
  const index = path ? `${path}/index.html` : "index.html";
  const candidates = pathname.endsWith("/")
    ? [index, path, `${path}.html`]
    : [path, `${path}.html`, index];
  if (version.manifest.fallback) candidates.push(version.manifest.fallback);
  for (const candidate of candidates) {
    // site.json names data sources and their addresses, which are the editors' business.
    if (candidate === MANIFEST_PATH || !Object.hasOwn(version.files, candidate)) continue;
    const entry = version.files[candidate] as FileEntry;
    return { path: candidate, entry, isFolder: candidate === index };
  }
  return null;
}

export const fileResponse = Effect.fnUntraced(function* (
  request: Request,
  { path, entry }: FoundFile,
  read: Answer<Uint8Array>,
  extraHeaders: Record<string, string>,
) {
  const etag = `"${entry.hash}"`;
  const type = typeOf(path);
  const headers = new Headers({
    ...extraHeaders,
    etag,
    "accept-ranges": "bytes",
    "content-type": type ?? "application/octet-stream",
  });
  if (!type) headers.set("content-disposition", "attachment");

  const known = request.headers.get("if-none-match");
  if (known?.split(",").some((tag) => ["*", etag].includes(tag.trim().replace(/^W\//, ""))))
    return new Response(null, { status: 304, headers });

  headers.set("content-length", String(entry.size));
  if (request.method === "HEAD") return new Response(null, { headers });

  const ifRange = request.headers.get("if-range");
  const range =
    ifRange === null || ifRange === etag
      ? parseRange(request.headers.get("range"), entry.size)
      : null;
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${entry.size}`);
    headers.set("content-length", "0");
    return new Response(null, { status: 416, headers });
  }
  const bytes = (yield* read) as Uint8Array<ArrayBuffer>;
  if (!range) return new Response(bytes, { headers });
  headers.set("content-range", `bytes ${range.start}-${range.end}/${entry.size}`);
  headers.set("content-length", String(range.end - range.start + 1));
  return new Response(bytes.subarray(range.start, range.end + 1), { status: 206, headers });
});

/** One range. Null means send the whole file, which is also the right answer to several ranges. */
function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const [, from, to] = match;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  if (from && to && Number(to) < Number(from)) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}
