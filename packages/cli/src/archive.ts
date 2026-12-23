/** The .tar.gz a site travels in: a plain folder, or an export with archive.json, files/ and data/. */
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
  ARCHIVE,
  type ArchiveInfo,
  FORMAT_VERSION,
  LIMITS,
  MANIFEST_PATH,
} from "@agent-sites/format";
import { type ParsedTarEntryWithData, packTar, unpackTar } from "modern-tar";
import { CliError } from "./errors.ts";
import { isHidden } from "./folder.ts";

/** The server holds one part in memory at a time, and may have little. Its exports use this size. */
const PART_BYTES = 4 * 1024 * 1024;
const NEWLINE = 10;

/** Path -> content. */
export type Files = Map<string, Uint8Array>;

export interface Archive {
  files: Files;
  /** archive.json. Null when it is not an export; only an export has data. */
  info: Uint8Array | null;
  /** Collection -> documents as JSON Lines. */
  data: Files;
}

/** Files alone. */
export const plain = (files: Files): Archive => ({ files, info: null, data: new Map() });

export async function pack({ files, info, data }: Archive): Promise<Uint8Array> {
  const entries: Files = new Map(files);
  if (info || data.size) {
    entries.clear();
    entries.set(ARCHIVE.info, info ?? newInfo(files));
    for (const [path, bytes] of files) entries.set(ARCHIVE.files + path, bytes);
    for (const [collection, bytes] of data)
      for (const [index, part] of split(bytes).entries())
        entries.set(`${ARCHIVE.data}${collection}${index ? `.${index + 1}` : ""}.jsonl`, part);
  }
  const tar = await packTar(
    [...entries].map(([name, body]) => ({
      header: { name, size: body.length, type: "file" as const },
      body,
    })),
  );
  const archive = await promisify(gzip)(tar);
  if (archive.length > LIMITS.archiveBytes)
    throw new CliError(
      "failed",
      `This is ${Math.ceil(archive.length / 1024 / 1024)} MB compressed; a server takes ${LIMITS.archiveBytes / 1024 / 1024} MB. Leave out what the site does not need.`,
    );
  return archive;
}

/** Whole lines up to PART_BYTES. A single longer line is a part of its own. */
function split(bytes: Uint8Array): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let start = 0;
  while (bytes.length - start > PART_BYTES) {
    const before = bytes.lastIndexOf(NEWLINE, start + PART_BYTES - 1);
    const end = before >= start ? before : bytes.indexOf(NEWLINE, start);
    if (end === -1) break;
    parts.push(bytes.subarray(start, end + 1));
    start = end + 1;
  }
  if (start < bytes.length || !parts.length) parts.push(bytes.subarray(start));
  return parts;
}

function newInfo(files: Files): Uint8Array {
  const { name } = JSON.parse(new TextDecoder().decode(files.get(MANIFEST_PATH)));
  const info: ArchiveInfo = {
    format: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    name,
    slug: "import",
    version: 1,
  };
  return new TextEncoder().encode(JSON.stringify(info));
}

export async function unpack(bytes: Uint8Array): Promise<Archive> {
  let unpacked: ParsedTarEntryWithData[];
  try {
    // The limit stops a small file from unpacking to more than this machine can hold.
    const tar = await promisify(gunzip)(bytes, { maxOutputLength: 8 * LIMITS.siteBytes });
    unpacked = await unpackTar(tar, { strict: true });
  } catch {
    throw new CliError("failed", "This is not a complete .tar.gz file.");
  }
  let entries: Files = new Map();
  for (const { header, data } of unpacked) {
    const path = header.name.replace(/^(\.\/+)+/, "");
    if (header.type === "file") entries.set(path, data ?? new Uint8Array());
    // node_modules is left out of a site anyway, and is full of links.
    else if (header.type !== "directory" && !isHidden(path))
      throw new CliError(
        "failed",
        `"${path}" in the archive is a ${header.type}. Only plain files can be used; to pack what links point to, add -h to the tar command.`,
      );
  }

  // Made with `tar czf site.tar.gz my-site`: everything is in one folder.
  const top = `${[...entries.keys()][0]?.split("/")[0]}/`;
  if (
    [...entries.keys()].every((path) => path.startsWith(top)) &&
    [MANIFEST_PATH, ARCHIVE.info, "index.html"].some((path) => entries.has(top + path))
  )
    entries = new Map([...entries].map(([path, body]) => [path.slice(top.length), body]));
  return asExport(entries) ?? plain(entries);
}

/** Also for a folder on disk in the layout of an unpacked export, such as the ones in examples/. */
export function asExport(entries: Files): Archive | null {
  const info = entries.get(ARCHIVE.info);
  if (!info || entries.has(MANIFEST_PATH) || !entries.has(ARCHIVE.files + MANIFEST_PATH))
    return null;
  const archive: Archive = { files: new Map(), info, data: new Map() };
  const parts: { collection: string; part: number; bytes: Uint8Array }[] = [];
  for (const [path, bytes] of entries) {
    if (path.startsWith(ARCHIVE.files)) archive.files.set(path.slice(ARCHIVE.files.length), bytes);
    if (!path.startsWith(ARCHIVE.data)) continue;
    // A large collection comes as stops.jsonl, stops.2.jsonl and so on.
    const [, collection, part = "1"] =
      /^([a-z][a-z0-9_-]{0,62})(?:\.(\d+))?\.jsonl$/.exec(path.slice(ARCHIVE.data.length)) ?? [];
    if (!collection)
      throw new CliError("failed", `"${path}" in the export is not a file of any collection.`);
    parts.push({ collection, part: Number(part), bytes });
  }
  for (const { collection, bytes } of parts.sort((a, b) => a.part - b.part))
    archive.data.set(
      collection,
      Buffer.concat([archive.data.get(collection) ?? new Uint8Array(), bytes]),
    );
  return archive;
}

/** Which version of which site a server's export is. Both go into names on this disk. */
export function exportOf({ info }: Archive): { slug: string; version: number } {
  let about: { slug?: unknown; version?: unknown } = {};
  try {
    about = { ...JSON.parse(new TextDecoder().decode(info ?? undefined)) };
  } catch {}
  const { slug, version } = about;
  if (typeof version !== "number")
    throw new CliError("failed", "What the server sent is not an export of a site.");
  return { slug: checkSlug(slug), version };
}

export function checkSlug(slug: unknown): string {
  if (typeof slug === "string" && /^[a-z0-9-]+$/.test(slug)) return slug;
  throw new CliError(
    "failed",
    `The server calls the site ${JSON.stringify(slug)}, which is not a site's address.`,
  );
}
