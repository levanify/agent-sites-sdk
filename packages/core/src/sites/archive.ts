/**
 * Reading and writing .tar.gz files. Nothing is unpacked to a disk, but an archive comes from a
 * stranger's machine and its paths and sizes are not to be believed.
 */
import { ARCHIVE, LIMITS, MANIFEST_PATH } from "@agent-sites/format";
import { createTarPacker, type TarHeader, unpackTar } from "modern-tar";
import { SiteError } from "../errors.ts";

/** Files and documents of one archive, unpacked. All of it is in memory during an import. */
export const CONTENT_BYTES = LIMITS.siteBytes;
/** Stops a decompression bomb. Higher, because folders like node_modules pass through unkept. */
const UNPACKED_BYTES = 2 * LIMITS.siteBytes;
const SLICE = 64 * 1024;
const MAX_ENTRIES = LIMITS.filesPerSite + LIMITS.collections + 1;

export interface Archive {
  /** Site files by path. */
  files: Map<string, Uint8Array>;
  /** Only in an export: `archive.json`, and JSON Lines by collection. */
  info: Uint8Array | null;
  data: Map<string, Uint8Array>;
}

const tooBig = () =>
  new SiteError(
    "limit",
    `The archive is too large. It may have ${LIMITS.archiveBytes} bytes compressed and ${CONTENT_BYTES} bytes of files and data. Leave out what the site does not need.`,
  );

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

function atMost(limit: number) {
  let bytes = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.length;
      if (bytes > limit) throw tooBig();
      controller.enqueue(chunk);
    },
  });
}

const isMacJunk = (path: string) => /(^|\/)(\._[^/]*|\.DS_Store)$/.test(path);
const isToolFolder = (path: string) => /(^|\/)(node_modules|\.git)(\/|$)/.test(path);
/** Where an export keeps site files. There a folder called node_modules was committed on purpose. */
const inExport = (path: string) => /^([^/]+\/)?files\//.test(path);
const withoutDot = (name: string) => name.replace(/^(\.\/+)+/, "");

/** Decides whether to keep an entry before its body is read. Throws if it has no place here. */
function keep(header: TarHeader): boolean {
  const path = withoutDot(header.name);
  if (isMacJunk(path) || (isToolFolder(path) && !inExport(path))) return false;
  if (header.type === "directory") return false;
  if (header.type !== "file")
    throw new SiteError(
      "invalid",
      `"${path}" is a ${header.type}. Only plain files are accepted; to follow links, add -h to the tar command.`,
    );
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes(".."))
    throw new SiteError("invalid", `The archive has an unsafe path: "${path}".`);
  return true;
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

function unpack(body: Uint8Array) {
  let count = 0;
  let bytes = 0;
  return unpackTar(
    streamOf(body).pipeThrough(new DecompressionStream("gzip")).pipeThrough(atMost(UNPACKED_BYTES)),
    {
      strict: true,
      filter(header) {
        if (!keep(header)) return false;
        if (++count > MAX_ENTRIES)
          throw new SiteError(
            "limit",
            `The archive has too many files; a site can have ${LIMITS.filesPerSite}.`,
          );
        bytes += header.size;
        if (bytes > CONTENT_BYTES) throw tooBig();
        return true;
      },
    },
  );
}

async function unpackPadded(body: Uint8Array) {
  for (const end of possibleEnds(body))
    try {
      return await unpack(body.subarray(0, end));
    } catch (error) {
      if (error instanceof SiteError) throw error;
    }
  throw new SiteError(
    "invalid",
    "This is not a complete .tar.gz file. Make one with: tar czf site.tar.gz -C <folder> .",
  );
}

export async function readArchive(body: Uint8Array): Promise<Archive> {
  if (body.length > LIMITS.archiveBytes) throw tooBig();
  let entries = new Map<string, Uint8Array>();
  for (const { header, data } of await unpackPadded(body))
    entries.set(withoutDot(header.name), data ?? new Uint8Array());

  // Only a folder that visibly holds a site is taken off. A lone "assets/" is part of the paths.
  const top = `${entries.keys().next().value?.split("/")[0]}/`;
  const wrapped = [...entries.keys()].every((path) => path.startsWith(top));
  if (wrapped && (entries.has(top + MANIFEST_PATH) || entries.has(top + ARCHIVE.info)))
    entries = new Map([...entries].map(([path, bytes]) => [path.slice(top.length), bytes]));

  const isExport =
    entries.has(ARCHIVE.info) &&
    [...entries.keys()].every(
      (path) =>
        path === ARCHIVE.info || path.startsWith(ARCHIVE.files) || path.startsWith(ARCHIVE.data),
    );
  if (!isExport)
    return {
      files: new Map([...entries].filter(([path]) => !isToolFolder(path))),
      info: null,
      data: new Map(),
    };
  const under = (folder: string, suffix = "") =>
    new Map(
      [...entries]
        .filter(([path]) => path.startsWith(folder) && path.endsWith(suffix))
        .map(([path, bytes]) => [path.slice(folder.length, path.length - suffix.length), bytes]),
    );
  return {
    files: under(ARCHIVE.files),
    info: entries.get(ARCHIVE.info) as Uint8Array,
    data: under(ARCHIVE.data, ".jsonl"),
  };
}

export interface ArchiveEntry {
  path: string;
  size: number;
  body: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

/** Reads one body at a time. Refuses more than `readArchive` accepts: an export must import. */
export function writeArchive(entries: ArchiveEntry[], modified: Date): ReadableStream<Uint8Array> {
  if (entries.reduce((sum, entry) => sum + entry.size, 0) > CONTENT_BYTES)
    throw new SiteError(
      "limit",
      "This site and its data are too large for one archive. Download it without data and read the collections with query_data.",
    );
  const { readable, controller } = createTarPacker();
  const pack = async () => {
    for (const { path, size, body } of entries) {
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
