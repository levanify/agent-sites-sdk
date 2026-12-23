/** Turns a response into the documents a source should have. No I/O. */
import { LIMITS, type Source } from "@agent-sites/format";
import { ID } from "../data/fields.ts";
import { SiteError } from "../errors.ts";
import { hashToken } from "../ids.ts";

type Data = Record<string, unknown>;

export interface MappedRows {
  /** Document id -> data. */
  documents: Map<string, Data>;
  skipped: number;
}

export async function mapRows(source: Source, response: unknown): Promise<MappedRows> {
  const rows = pick(response, source.items);
  const where = source.items ? `"${source.items}" in the response` : "The response";
  if (!Array.isArray(rows))
    throw new SiteError(
      "upstream",
      `${where} is ${describe(rows)}, not an array. Set "items" to the path of the array.`,
    );
  if (rows.length > LIMITS.sourceRows)
    throw new SiteError(
      "upstream",
      `The response has ${rows.length} rows; at most ${LIMITS.sourceRows} are allowed. Use a URL that returns fewer.`,
    );

  const documents = new Map<string, Data>();
  for (const row of rows) {
    if (!isObject(row)) continue;
    const id = await documentId(pick(row, source.key ?? ""));
    if (id === null || documents.has(id)) continue;
    const data = source.fields ? pickFields(row, source.fields) : row;
    if (jsonBytes(data) > LIMITS.documentBytes)
      throw new SiteError(
        "upstream",
        `Row "${id}" is larger than ${LIMITS.documentBytes / 1024} KB. Use "fields" to keep only what the page needs.`,
      );
    documents.set(id, data);
  }
  // Going on would delete every stored row because of a wrong path.
  if (rows.length > 0 && documents.size === 0)
    throw new SiteError(
      "upstream",
      `None of the ${rows.length} rows has a text or number at "${source.key}". Set "key" to the path of the value that identifies each row.`,
    );
  return { documents, skipped: rows.length - documents.size };
}

export function mapSnapshot(response: unknown, fetchedAt: Date): Map<string, Data> {
  const data = { value: response, fetchedAt: fetchedAt.toISOString() };
  if (jsonBytes(data) > LIMITS.documentBytes)
    throw new SiteError(
      "upstream",
      `The response does not fit in one document of ${LIMITS.documentBytes / 1024} KB. Set "mode" to "rows" to store each element as its own document.`,
    );
  return new Map([["latest", data]]);
}

/** Follow a dot path through objects and arrays. Undefined when it leads nowhere. */
function pick(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path ? path.split(".") : []) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, part))
      return undefined;
    current = (current as Data)[part];
  }
  return current;
}

function pickFields(row: Data, fields: Record<string, string>): Data {
  const data: Data = {};
  for (const [name, path] of Object.entries(fields)) {
    const value = pick(row, path);
    if (value !== undefined) data[name] = value;
  }
  return data;
}

/**
 * Plain keys are used as they are. Others become a readable part plus a hash of the whole key, so
 * the same key always gives the same id and "a b" and "a/b" stay apart.
 */
async function documentId(key: unknown): Promise<string | null> {
  if ((typeof key !== "string" && typeof key !== "number") || key === "") return null;
  const text = String(key);
  if (ID.test(text)) return text;
  const readable = text.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-/, "");
  const hash = (await hashToken(text)).slice(0, 20);
  return `${readable.slice(0, 40) || "row"}-${hash}`.replace("--", "-");
}

const isObject = (value: unknown): value is Data =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describe = (value: unknown) =>
  value === undefined ? "missing" : value === null ? "null" : `a single ${typeof value}`;

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
