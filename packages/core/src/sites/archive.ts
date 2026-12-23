/**
 * Reading and writing .tar.gz files. Nothing is unpacked to a disk, but an archive comes from a
 * stranger's machine and its paths and sizes are not to be believed.
 *
 * A Worker has 128 MB of memory, and the compressed body may take half of it. So an archive is read
 * several times over, first for its paths and then for its contents, with one file held at a time.
 */
import { ARCHIVE, LIMITS, MANIFEST_PATH } from "@agent-sites/format";
import { createTarDecoder, createTarPacker, type TarHeader } from "modern-tar";
import { SiteError } from "../errors.ts";

/**
 * Stops a decompression bomb. The part over the two limits is room for folders like node_modules,
 * which are skipped but still have to be unpacked to get past them.
 */
const UNPACKED_BYTES = LIMITS.siteBytes + LIMITS.importDataBytes + 50 * 1024 * 1024;
/** Keeps the list of paths small. `checkFiles` counts exactly. */
const MAX_ENTRIES = LIMITS.filesPerSite + 1_000;
/** Room for a site's longest path inside two folders. */
const PATH_LENGTH = 2 * LIMITS.pathLength;
const SLICE = 64 * 1024;

/** What an entry is, once the layout of the whole archive is known. */
export type Place =
  | { kind: "info" }
  | { kind: "file"; path: string }
  | { kind: "data"; collection: string; part: number };

interface Entry<Where> {
  place: Where;
  /** Reads the contents into memory. Only possible before going on to the next entry. */
  bytes(): Promise<Uint8Array>;
}

export interface Archive {
  /** Size of each site file by path. */
  files: Map<string, { size: number }>;
  /** Number of parts of each collection. Only an export has any. */
  collections: Map<string, number>;
  dataBytes: number;
  /** Goes through the archive from the start, each time it is called. */
  entries(): AsyncGenerator<Entry<Place>>;
}

const limit = (message: string) => new SiteError("limit", message);

/** In slices, because a Blob or a Response would copy the whole body. */
function streamOf(body: Uint8Array): ReadableStream<BufferSource> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= body.length) return controller.close();
      controller.enqueue(body.subarray(at, at + SLICE) as BufferSource);
      at += SLICE;
    },
  });
}

/** `list` stops sooner and says why; this also counts headers and what follows the end of the tar. */
function atMost(most: number) {
  let bytes = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.length;
      if (bytes > most) throw limit(`The archive unpacks to more than ${most} bytes.`);
      controller.enqueue(chunk);
    },
  });
}

async function* scan(body: Uint8Array): AsyncGenerator<Entry<TarHeader>> {
  const entries = streamOf(body)
    .pipeThrough(new DecompressionStream("gzip"))
    .pipeThrough(atMost(UNPACKED_BYTES))
    .pipeThrough(createTarDecoder({ strict: true }))
    .getReader();
  try {
    for (let next = await entries.read(); !next.done; next = await entries.read()) {
      const { header, body: content } = next.value;
      let used = false;
      yield {
        place: header,
        bytes() {
          used = true;
          return collect(content, header.size);
        },
      };
      // Not cancel(): the decoder reads ahead, and cancelling this body would detach the next one.
      if (!used) await content.pipeTo(new WritableStream());
    }
  } finally {
    await entries.cancel().catch(() => {}); // For a reader that stopped early.
  }
}

async function collect(stream: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  let at = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    bytes.set(next.value, at);
    at += next.value.length;
  }
  return bytes;
}

const isMacJunk = (path: string) => /(^|\/)(\._[^/]*|\.DS_Store)$/.test(path);
const isToolFolder = (path: string) => /(^|\/)(node_modules|\.git)(\/|$)/.test(path);
/** Where an export keeps site files. There a folder called node_modules was committed on purpose. */
const inExport = (path: string) => /^([^/]+\/)?files\//.test(path);
const isData = (path: string) => /^([^/]+\/)?data\/[^/]+\.jsonl$/.test(path);
const withoutDot = (name: string) => name.replace(/^(\.\/+)+/, "");

/** Whether an entry could belong to a site. Throws if it has no place in any archive. */
function keep(path: string, type: TarHeader["type"]): boolean {
  if (isMacJunk(path) || (isToolFolder(path) && !inExport(path))) return false;
  if (type === "directory") return false;
  if (path.length > PATH_LENGTH)
    throw new SiteError(
      "invalid",
      `The archive has a path of ${path.length} characters; a site's can have ${LIMITS.pathLength}.`,
    );
  if (type !== "file")
    throw new SiteError(
      "invalid",
      `"${path}" is a ${type}. Only plain files are accepted; to follow links, add -h to the tar command.`,
    );
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes(".."))
    throw new SiteError("invalid", `The archive has an unsafe path: "${path}".`);
  return true;
}

/** Sizes by path of everything that is not junk. Later passes only read what this has let through. */
async function list(body: Uint8Array): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const parts = { "site files": 0, "documents in data/": 0, "node_modules or .git": 0 };
  for await (const { place: header } of scan(body)) {
    const path = withoutDot(header.name);
    const kept = keep(path, header.type);
    if (kept) {
      // Whatever its folder: only the last size would be checked, but every copy would be stored.
      if (sizes.has(path))
        throw new SiteError("invalid", `"${path}" is in the archive twice. Keep one of them.`);
      if (header.size > LIMITS.fileBytes)
        throw limit(
          `"${path}" is ${header.size} bytes; one file in an archive can have at most ${LIMITS.fileBytes}.`,
        );
      sizes.set(path, header.size);
    }
    if (sizes.size > MAX_ENTRIES)
      throw limit(`The archive has too many files; a site can have ${LIMITS.filesPerSite}.`);
    parts[!kept ? "node_modules or .git" : isData(path) ? "documents in data/" : "site files"] +=
      header.size;
    const ranked = Object.entries(parts).sort(([, a], [, b]) => b - a);
    if (ranked.reduce((sum, [, bytes]) => sum + bytes, 0) > UNPACKED_BYTES)
      throw limit(
        `The archive unpacks to more than ${UNPACKED_BYTES} bytes, most of it ${ranked[0]?.[0]}. A site can have ${LIMITS.siteBytes} bytes of files, and an import ${LIMITS.importDataBytes} bytes of documents.`,
      );
  }
  return sizes;
}

/**
 * Where the gzip data can end. macOS tar pads what it writes to a pipe with zeros, which
 * DecompressionStream refuses. Gzip ends with the unpacked size, and for a tar that is always whole
 * blocks of 512 bytes, which nearly always leaves one place.
 */
function possibleEnds(body: Uint8Array): number[] {
  let last = body.length;
  while (last > 0 && body[last - 1] === 0) last--;
  if (body.length - last <= 2) return [body.length];
  const view = new DataView(body.buffer, body.byteOffset, body.length);
  return [last, last + 1, last + 2].filter(
    (end) => end >= 4 && view.getUint32(end - 4, true) % 512 === 0,
  );
}

async function listPadded(padded: Uint8Array) {
  for (const end of possibleEnds(padded)) {
    const body = padded.subarray(0, end);
    try {
      return { body, sizes: await list(body) };
    } catch (error) {
      if (error instanceof SiteError) throw error;
    }
  }
  throw new SiteError(
    "invalid",
    "This is not a complete .tar.gz file. Make one with: tar czf site.tar.gz -C <folder> .",
  );
}

/** Tells what each path is, from the paths alone. Null for what is left out. */
function layout(paths: string[]): (path: string) => Place | null {
  // Only a folder that visibly holds a site is taken off. A lone "assets/" is part of the paths.
  const folder = `${paths[0]?.split("/")[0]}/`;
  const wrapped =
    paths.every((path) => path.startsWith(folder)) &&
    [MANIFEST_PATH, ARCHIVE.info].some((name) => paths.includes(folder + name));
  const top = wrapped ? folder : "";
  const isExport =
    paths.includes(top + ARCHIVE.info) &&
    paths.every((path) =>
      [ARCHIVE.info, ARCHIVE.files, ARCHIVE.data].some((name) => path.startsWith(top + name)),
    );
  return (full) => {
    const path = full.slice(top.length);
    if (!isExport) return isToolFolder(path) ? null : { kind: "file", path };
    if (path === ARCHIVE.info) return { kind: "info" };
    if (path.startsWith(ARCHIVE.files))
      return { kind: "file", path: path.slice(ARCHIVE.files.length) };
    const data = /^([a-z][a-z0-9_-]{0,62})(?:\.([2-9]|[1-9]\d{1,5}))?\.jsonl$/.exec(
      path.slice(ARCHIVE.data.length),
    );
    if (!data)
      throw new SiteError("invalid", `"${path}" in the archive is not a file of any collection.`);
    return { kind: "data", collection: data[1] as string, part: Number(data[2] ?? 1) };
  };
}

export async function openArchive(padded: Uint8Array): Promise<Archive> {
  if (padded.length > LIMITS.archiveBytes)
    throw limit(
      `The archive is ${padded.length} bytes compressed; at most ${LIMITS.archiveBytes} are allowed.`,
    );
  const { body, sizes } = await listPadded(padded);
  const placeOf = layout([...sizes.keys()]);
  const archive: Archive = {
    files: new Map(),
    collections: new Map(),
    dataBytes: 0,
    async *entries() {
      for await (const { place: header, bytes } of scan(body)) {
        const path = withoutDot(header.name);
        const place = keep(path, header.type) && placeOf(path);
        if (place) yield { place, bytes };
      }
    },
  };
  const last = new Map<string, number>();
  for (const [path, size] of sizes) {
    const place = placeOf(path);
    if (place?.kind === "file") archive.files.set(place.path, { size });
    if (place?.kind !== "data") continue;
    const { collection, part } = place;
    archive.collections.set(collection, (archive.collections.get(collection) ?? 0) + 1);
    last.set(collection, Math.max(last.get(collection) ?? 0, part));
    archive.dataBytes += size;
  }
  for (const [collection, parts] of archive.collections)
    if (last.get(collection) !== parts)
      throw new SiteError(
        "invalid",
        `A file of the collection "${collection}" is missing from the archive. Export the site again.`,
      );
  return archive;
}

export interface ArchiveEntry {
  path: string;
  size: number;
  body: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

/** Takes one entry at a time, so an archive can be far larger than memory. */
export function writeArchive(
  entries: AsyncIterable<ArchiveEntry>,
  modified: Date,
): ReadableStream<Uint8Array> {
  const { readable, controller } = createTarPacker();
  const pack = async () => {
    for await (const { path, size, body } of entries) {
      const entry = controller.add({ name: path, size, mtime: modified, type: "file" }).getWriter();
      for await (const chunk of body) await entry.write(chunk);
      await entry.close();
    }
    controller.finalize();
  };
  // By now the response has started: breaking the stream is the only way to report a failure.
  pack().catch((error) => controller.error(error));
  return readable.pipeThrough(
    new CompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
}
