/** Turns a file of a version into a response. */
import { typeOf } from "@agent-sites/format";
import { Effect } from "effect";
import type { Answer, FileEntry } from "../contracts.ts";

export const fileResponse = Effect.fnUntraced(function* (
  request: Request,
  { path, entry }: { path: string; entry: FileEntry },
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
