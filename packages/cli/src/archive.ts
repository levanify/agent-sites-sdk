/** The .tar.gz a site travels in: a plain folder, or an export with archive.json, files/ and data/. */
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { createGunzip, gunzip, gzip } from "node:zlib";
import {
  ARCHIVE,
  type ArchiveInfo,
  archiveLayout,
  dataPath,
  FORMAT_VERSION,
  isArchiveJunk,
  LIMITS,
  MANIFEST_PATH,
  type Manifest,
} from "@agent-sites/format";
import { Clock, Effect, Result } from "effect";
import {
  createTarDecoder,
  type ParsedTarEntry,
  type ParsedTarEntryWithData,
  packTar,
  unpackTar,
} from "modern-tar";
import { onDisk } from "./disk.ts";
import { type CliError, failed } from "./errors.ts";
import { parseObject } from "./json.ts";
import { isHidden } from "./names.ts";

/** The server holds one part in memory at a time, and may have little. Its exports use this size. */
const PART_BYTES = 4 * 1024 * 1024;
/** Stops a small file from unpacking to more than this machine can hold. */
const UNPACKED_MB = 400;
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

export const pack = Effect.fn("pack")(function* ({ files, info, data }: Archive) {
  const entries: Files = new Map(files);
  if (info || data.size) {
    entries.clear();
    entries.set(ARCHIVE.info, info ?? newInfo(files, yield* Clock.currentTimeMillis));
    for (const [path, bytes] of files) entries.set(ARCHIVE.files + path, bytes);
    for (const [collection, bytes] of data)
      for (const [index, part] of split(bytes).entries())
        entries.set(dataPath(collection, index + 1), part);
  }
  const members = [...entries].map(([name, body]) => ({
    header: { name, size: body.length, type: "file" as const },
    body,
  }));
  const tar = yield* onDisk(() => packTar(members));
  const archive = yield* onDisk(() => promisify(gzip)(tar));
  if (archive.length > LIMITS.archiveBytes)
    return yield* failed(
      `This is ${Math.ceil(archive.length / 1024 / 1024)} MB compressed; a server takes ${LIMITS.archiveBytes / 1024 / 1024} MB. Leave out what the site does not need.`,
    );
  return new Uint8Array(archive);
});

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

function newInfo(files: Files, now: number): Uint8Array {
  const { name } = JSON.parse(new TextDecoder().decode(files.get(MANIFEST_PATH))) as Manifest;
  const info: ArchiveInfo = {
    format: FORMAT_VERSION,
    exportedAt: new Date(now).toISOString(),
    name,
    slug: "import",
    version: 1,
  };
  return new TextEncoder().encode(JSON.stringify(info));
}

const damaged = () => failed("This is not a complete .tar.gz file.");
const withoutDot = (name: string) => name.replace(/^(\.\/+)+/, "");

export const unpack = Effect.fn("unpack")(function* (bytes: Uint8Array) {
  const tar = yield* Effect.tryPromise({
    try: () => promisify(gunzip)(bytes, { maxOutputLength: UNPACKED_MB * 1024 * 1024 }),
    catch: (error) =>
      (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
        ? failed(
            `This unpacks to more than ${UNPACKED_MB} MB, which is too large for this command. Only "agent-sites export" takes a site of any size.`,
          )
        : damaged(),
  });
  const unpacked: ParsedTarEntryWithData[] = yield* Effect.tryPromise({
    try: () => unpackTar(tar, { strict: true }),
    catch: damaged,
  });
  const entries: Files = new Map();
  for (const { header, data } of unpacked) {
    const path = withoutDot(header.name);
    if (header.type === "directory" || isArchiveJunk(path)) continue;
    if (header.type === "file") {
      if (entries.has(path))
        return yield* failed(`"${path}" is in the archive twice. Keep one of them.`);
      entries.set(path, data ?? new Uint8Array());
    }
    // Hidden files are left out of a site anyway.
    else if (!isHidden(path))
      return yield* failed(
        `"${path}" in the archive is a ${header.type}. Only plain files can be used; to pack what links point to, add -h to the tar command.`,
      );
  }
  return yield* Effect.fromResult(arrange(entries));
});

/** Also for a folder on disk in the layout of an unpacked export, such as the ones in examples/. */
export const asExport = (entries: Files): Result.Result<Archive | null, CliError> =>
  Result.map(arrange(entries), (archive) => (archive.info ? archive : null));

function arrange(entries: Files): Result.Result<Archive, CliError> {
  // A page without a site.json is enough here: importing it makes one.
  const markers = [MANIFEST_PATH, ARCHIVE.info, "index.html"];
  const layout = archiveLayout([...entries.keys()], markers);
  if (!layout.ok) return Result.fail(failed(layout.problem));
  const archive = plain(new Map());
  const parts = new Map<string, Uint8Array[]>();
  for (const [path, place] of layout.places) {
    const bytes = entries.get(path) as Uint8Array;
    if (place.kind === "info") archive.info = bytes;
    if (place.kind === "file") archive.files.set(place.path, bytes);
    if (place.kind === "data") {
      const found = parts.get(place.collection) ?? [];
      found[place.part - 1] = bytes;
      parts.set(place.collection, found);
    }
  }
  for (const [collection, found] of parts) archive.data.set(collection, Buffer.concat(found));
  return Result.succeed(archive);
}

/**
 * Goes through an archive of any size without unpacking it into memory. `visit` reads the body of
 * each entry to its end, and ends the search by returning true.
 */
const scan = (
  bytes: Uint8Array,
  visit: (path: string, entry: ParsedTarEntry) => Effect.Effect<boolean, CliError>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => Readable.from([bytes]).pipe(createGunzip({ chunkSize: 1024 * 1024 }))),
    Effect.fnUntraced(function* (tar) {
      const entries = (Readable.toWeb(tar) as ReadableStream<Uint8Array>)
        .pipeThrough(createTarDecoder({ strict: true }))
        .getReader();
      for (let next = yield* read(entries); !next.done; next = yield* read(entries))
        if (yield* visit(withoutDot(next.value.header.name), next.value)) return;
    }),
    (tar) => Effect.sync(() => tar.destroy()),
  );
const read = <A>(reader: ReadableStreamDefaultReader<A>) =>
  Effect.tryPromise({ try: () => reader.read(), catch: damaged });

/** Finds archive.json in an export that may be too large to unpack. */
export const readInfo = Effect.fn("readInfo")(function* (bytes: Uint8Array) {
  let info: Uint8Array | null = null;
  yield* scan(
    bytes,
    Effect.fnUntraced(function* (path, { body }) {
      const all = yield* Effect.tryPromise({
        try: () => new Response(body as BodyInit).arrayBuffer(),
        catch: damaged,
      });
      if (path === ARCHIVE.info) info = new Uint8Array(all);
      return info !== null;
    }),
  );
  return info as Uint8Array | null;
});

/** Counts the files and, by collection, the documents of an export of any size. */
export const countContents = Effect.fn("countContents")(function* (bytes: Uint8Array) {
  const lines = new Map<string, number>();
  yield* scan(
    bytes,
    Effect.fnUntraced(function* (path, { header, body }) {
      const chunks = body.getReader();
      let count = 0;
      for (let next = yield* read(chunks); !next.done; next = yield* read(chunks))
        // Not byte by byte: this may go through gigabytes.
        for (let at = next.value.indexOf(NEWLINE); at !== -1; count++)
          at = next.value.indexOf(NEWLINE, at + 1);
      if (header.type === "file") lines.set(path, count);
      return false;
    }),
  );
  const layout = archiveLayout([...lines.keys()]);
  if (!layout.ok) return yield* failed(layout.problem);
  let files = 0;
  const collections: Record<string, number> = {};
  for (const [path, place] of layout.places) {
    if (place.kind === "file") files++;
    if (place.kind === "data")
      collections[place.collection] =
        (collections[place.collection] ?? 0) + (lines.get(path) as number);
  }
  return { files, collections };
});

/** Which version of which site a server's export is. Both go into names on this disk. */
export function exportOf(
  info: Uint8Array | null,
): Result.Result<{ slug: string; version: number }, CliError> {
  const { slug, version } = parseObject(new TextDecoder().decode(info ?? undefined)) ?? {};
  if (typeof version !== "number")
    return Result.fail(failed("What the server sent is not an export of a site."));
  return Result.map(checkSlug(slug), (checked) => ({ slug: checked, version }));
}

export const checkSlug = (slug: unknown): Result.Result<string, CliError> =>
  typeof slug === "string" && /^[a-z0-9-]+$/.test(slug)
    ? Result.succeed(slug)
    : Result.fail(
        failed(`The server calls the site ${JSON.stringify(slug)}, which is not a site's address.`),
      );

export const jsonLines = (bytes: Uint8Array | undefined) =>
  new TextDecoder().decode(bytes).split("\n").filter(Boolean);

export const countDocuments = (data: Map<string, Uint8Array>) =>
  Object.fromEntries([...data].map(([name, bytes]) => [name, jsonLines(bytes).length]));
export const sum = (counts: Record<string, number>) =>
  Object.values(counts).reduce((total, number) => total + number, 0);
