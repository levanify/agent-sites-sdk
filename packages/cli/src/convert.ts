/** Turning what people have (a page, a CSV) into what a site is made of. */
import type { ArchivedDocument } from "@agent-sites/format";
import { FORMAT_VERSION, LIMITS, MANIFEST_PATH } from "@agent-sites/format";
import type { Files } from "./archive.ts";
import { UsageError } from "./errors.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** What the page calls itself, for sites without a site.json. */
export function pageTitle(html: string): string | undefined {
  const title =
    /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1] ?? /<h1[^>]*>([^<]+)<\/h1>/i.exec(html)?.[1];
  const text = title
    ?.replace(/&amp;/g, "&")
    .replace(/&(#39|apos);/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text?.slice(0, 100) || undefined;
}

/** Some tools save only the inside of a page. Without a charset and viewport it looks broken. */
export function wholePage(html: string, title: string): string {
  if (/<!doctype|<html[\s>]/i.test(html)) return html;
  const safe = title.replace(/[&<>]/g, (char) => `&#${char.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safe}</title>
</head>
<body>
${html}
</body>
</html>
`;
}

export function withManifest(files: Files, name: string): Files {
  if (files.has(MANIFEST_PATH)) return files;
  const manifest = { format: FORMAT_VERSION, name };
  return new Map([[MANIFEST_PATH, encode(`${JSON.stringify(manifest, null, 2)}\n`)], ...files]);
}

/** Declares the collection if it is new. Only editors can use it until someone decides otherwise. */
export function withCollection(files: Files, collection: string): { files: Files; added: boolean } {
  let manifest: { collections?: Record<string, unknown> };
  try {
    manifest = JSON.parse(decode(files.get(MANIFEST_PATH) as Uint8Array));
  } catch {
    // Reported with the other problems of site.json.
    return { files, added: false };
  }
  if (manifest.collections && Object.hasOwn(manifest.collections, collection))
    return { files, added: false };
  const collections = { ...manifest.collections, [collection]: {} };
  const text = `${JSON.stringify({ ...manifest, collections }, null, 2)}\n`;
  return { files: new Map(files).set(MANIFEST_PATH, encode(text)), added: true };
}

const VALID_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** JSON: an array of objects, or an object of id -> object. CSV: a header row, then rows. */
export function toDocuments(fileName: string, text: string): Uint8Array {
  const csv = /\.(csv|tsv)$/i.test(fileName);
  const rows = csv
    ? fromCsv(text, /\.tsv$/i.test(fileName) ? "\t" : ",")
    : fromJson(fileName, text);
  if (rows.length > LIMITS.documentsPerSite)
    throw new UsageError(
      `${fileName} has ${rows.length} rows; a site can hold ${LIMITS.documentsPerSite}.`,
    );
  const ids = rows.map((row) => String(row.id ?? ""));
  const keepIds = ids.every((id) => VALID_ID.test(id)) && new Set(ids).size === ids.length;
  const now = new Date().toISOString();
  const lines = rows.map((data, index) =>
    JSON.stringify({
      // Padded, so documents made in the same instant keep the order of the file.
      id: keepIds ? ids[index] : `row-${String(index + 1).padStart(6, "0")}`,
      data,
      createdAt: now,
      updatedAt: now,
      origin: "import",
    } as ArchivedDocument),
  );
  return encode(lines.map((line) => `${line}\n`).join(""));
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fromJson(fileName: string, text: string): Record<string, unknown>[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`${fileName} is not valid JSON: ${(error as Error).message}`);
  }
  if (Array.isArray(json) && json.every(isObject)) return json;
  if (isObject(json) && Object.keys(json).length && Object.values(json).every(isObject))
    return Object.entries(json).map(([id, data]) => ({ id, ...(data as Record<string, unknown>) }));
  throw new UsageError(
    `${fileName} must hold an array of objects, like [{"title": "…"}], or an object of objects.`,
  );
}

function fromCsv(text: string, separator: string): Record<string, unknown>[] {
  const [header, ...rows] = parseCsv(text.replace(/^\uFEFF/, ""), separator);
  if (!header?.some(Boolean))
    throw new UsageError("The first line of a CSV must name the columns.");
  const names = header.map((name, index) => name.trim() || `column${index + 1}`);
  return rows
    .filter((row) => row.some((value) => value !== ""))
    .map((row) =>
      Object.fromEntries(
        names.flatMap((name, index) => {
          const value = row[index] ?? "";
          return value === "" ? [] : [[name, typed(value)]];
        }),
      ),
    );
}

/** Numbers and booleans, but not codes such as "007" or a card number too long to be exact. */
function typed(value: string): string | number | boolean {
  if (value === "true" || value === "false") return value === "true";
  return /^-?(0|[1-9]\d{0,14})(\.\d{1,10})?$/.test(value) ? Number(value) : value;
}

function parseCsv(text: string, separator: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;
  const endRow = () => {
    rows.push([...row, value]);
    row = [];
    value = "";
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (quoted) {
      if (char !== '"') value += char;
      else if (text[i + 1] === '"') value += text[++i];
      else quoted = false;
    } else if (char === '"' && value === "") quoted = true;
    else if (char === separator) {
      row.push(value);
      value = "";
    } else if (char === "\n") endRow();
    else if (char !== "\r") value += char;
  }
  if (value || row.length) endRow();
  return rows;
}
