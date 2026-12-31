/**
 * Reading and writing .tar.gz files. Nothing is unpacked to a disk, but an archive comes from a
 * stranger's machine and its paths and sizes are not to be believed.
 *
 * A Worker has 128 MB of memory, and the compressed body may take half of it. So an archive is read
 * several times over, first for its paths and then for its contents, with one file held at a time.
 */
import { type ArchivePlace, archiveLayout, isArchiveJunk, LIMITS } from "@agent-sites/format";
import { Cause, Effect, Result, Schema, Stream } from "effect";
import { createTarDecoder, createTarPacker, type TarHeader } from "modern-tar";
import { isSiteError, refuse, type SiteError } from "../errors.ts";
import { attempt, certain } from "../library.ts";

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

interface Entry<Where> {
  place: Where;
  /** Reads the contents into memory. Only possible before going on to the next entry. */
  bytes: Effect.Effect<Uint8Array, SiteError | Unreadable>;
}

/** What was sent is no .tar.gz, or half of one. */
class Unreadable extends Schema.TaggedError<Unreadable, { readonly brand: unique symbol }>()(
  "Unreadable",
  { cause: Schema.Unknown },
) {}

export interface Archive {
  /** Size of each site file by path. */
  files: Map<string, { size: number }>;
  /** Number of parts of each collection. Only an export has any. */
  collections: Map<string, number>;
  dataBytes: number;
  /** Goes through the archive from the start, each time it is run. */
  entries: Stream.Stream<{ place: ArchivePlace; bytes: Effect.Effect<Uint8Array, SiteError> }>;
}

const limit = (message: string) => refuse("limit", message);
const invalid = (message: string) => refuse("invalid", message);

const reading = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: (cause) => (isSiteError(cause) ? cause : new Unreadable({ cause })),
  });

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
      if (bytes > most) controller.error(limit(`The archive unpacks to more than ${most} bytes.`));
      else controller.enqueue(chunk);
    },
  });
}

const scan = (body: Uint8Array): Stream.Stream<Entry<TarHeader>, SiteError | Unreadable> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() =>
          streamOf(body)
            .pipeThrough(new DecompressionStream("gzip"))
            .pipeThrough(atMost(UNPACKED_BYTES))
            .pipeThrough(createTarDecoder({ strict: true }))
            .getReader(),
        ),
        // For whoever stops early.
        (entries) => Effect.asVoid(Effect.exit(attempt(() => entries.cancel()))),
      );
      /** Gets past the contents of the entry before, which nobody may have read. */
      let skip = Effect.void as Effect.Effect<void, SiteError | Unreadable>;
      return Stream.fromEffectRepeat(
        Effect.gen(function* () {
          yield* skip;
          const next = yield* reading(() => reader.read());
          if (next.done) return yield* Cause.done();
          const { header, body: content } = next.value;
          let used = false;
          // Not cancel(): the decoder reads ahead, and cancelling this body would detach the next one.
          skip = Effect.suspend(() =>
            used ? Effect.void : reading(() => content.pipeTo(new WritableStream())),
          );
          return {
            place: header,
            bytes: Effect.suspend(() => {
              used = true;
              return collect(content, header.size);
            }),
          };
        }),
      );
    }),
  );

const collect = Effect.fnUntraced(function* (stream: ReadableStream<Uint8Array>, size: number) {
  const bytes = new Uint8Array(size);
  const reader = stream.getReader();
  const next = reading(() => reader.read());
  let at = 0;
  for (let part = yield* next; !part.done; part = yield* next) {
    bytes.set(part.value, at);
    at += part.value.length;
  }
  return bytes;
});

const isData = (path: string) => /^([^/]+\/)?data\/[^/]+\.jsonl$/.test(path);
const withoutDot = (name: string) => name.replace(/^(\.\/+)+/, "");

/** Whether an entry could belong to a site. Fails if it has no place in any archive. */
function keep(path: string, type: TarHeader["type"]): Result.Result<boolean, SiteError> {
  if (isArchiveJunk(path) || type === "directory") return Result.succeed(false);
  if (path.length > PATH_LENGTH)
    return Result.fail(
      invalid(
        `The archive has a path of ${path.length} characters; a site's can have ${LIMITS.pathLength}.`,
      ),
    );
  if (type !== "file")
    return Result.fail(
      invalid(
        `"${path}" is a ${type}. Only plain files are accepted; to follow links, add -h to the tar command.`,
      ),
    );
  if (path.startsWith("/") || path.includes("\\") || path.split("/").includes(".."))
    return Result.fail(invalid(`The archive has an unsafe path: "${path}".`));
  return Result.succeed(true);
}

/** Sizes by path of everything that is not junk. Later passes only read what this has let through. */
const list = Effect.fnUntraced(function* (body: Uint8Array) {
  const sizes = new Map<string, number>();
  const parts = { "site files": 0, "documents in data/": 0, "node_modules or .git": 0 };
  const add = (header: TarHeader): Result.Result<void, SiteError> =>
    Result.gen(function* () {
      const path = withoutDot(header.name);
      const kept = yield* keep(path, header.type);
      if (kept) {
        // Whatever its folder: only the last size would be checked, but every copy would be stored.
        if (sizes.has(path))
          return yield* Result.fail(
            invalid(`"${path}" is in the archive twice. Keep one of them.`),
          );
        if (header.size > LIMITS.fileBytes)
          return yield* Result.fail(
            limit(
              `"${path}" is ${header.size} bytes; one file in an archive can have at most ${LIMITS.fileBytes}.`,
            ),
          );
        sizes.set(path, header.size);
      }
      if (sizes.size > MAX_ENTRIES)
        return yield* Result.fail(
          limit(`The archive has too many files; a site can have ${LIMITS.filesPerSite}.`),
        );
      parts[!kept ? "node_modules or .git" : isData(path) ? "documents in data/" : "site files"] +=
        header.size;
      const ranked = Object.entries(parts).sort(([, a], [, b]) => b - a);
      if (ranked.reduce((sum, [, bytes]) => sum + bytes, 0) > UNPACKED_BYTES)
        return yield* Result.fail(
          limit(
            `The archive unpacks to more than ${UNPACKED_BYTES} bytes, most of it ${ranked[0]?.[0]}. A site can have ${LIMITS.siteBytes} bytes of files, and an import ${LIMITS.importDataBytes} bytes of documents.`,
          ),
        );
    });
  yield* Stream.runForEach(scan(body), ({ place }) => Effect.fromResult(add(place)));
  return sizes;
});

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

const listPadded = Effect.fnUntraced(function* (padded: Uint8Array) {
  for (const end of possibleEnds(padded)) {
    const body = padded.subarray(0, end);
    const sizes = yield* Effect.catchTag(list(body), "Unreadable", () => Effect.succeed(null));
    if (sizes) return { body, sizes };
  }
  return yield* invalid(
    "This is not a complete .tar.gz file. Make one with: tar czf site.tar.gz -C <folder> .",
  );
});

export const openArchive = Effect.fn("Transfer.openArchive")(function* (
  padded: Uint8Array,
): Effect.fn.Return<Archive, SiteError> {
  if (padded.length > LIMITS.archiveBytes)
    return yield* limit(
      `The archive is ${padded.length} bytes compressed; at most ${LIMITS.archiveBytes} are allowed.`,
    );
  const { body, sizes } = yield* listPadded(padded);
  const layout = archiveLayout([...sizes.keys()]);
  if (!layout.ok) return yield* invalid(layout.problem);
  const { places } = layout;
  const archive: Archive = {
    files: new Map(),
    collections: new Map(),
    dataBytes: 0,
    // It was read to its end once, so by now a failure would be ours.
    entries: scan(body).pipe(
      Stream.orDie,
      Stream.flatMap(({ place: header, bytes }) => {
        const place = places.get(withoutDot(header.name));
        const wanted = header.type === "file" && !isArchiveJunk(withoutDot(header.name));
        return place && wanted
          ? Stream.succeed({
              place,
              bytes: Effect.catchTag(bytes, "Unreadable", ({ cause }) => Effect.die(cause)),
            })
          : Stream.empty;
      }),
    ),
  };
  for (const [path, size] of sizes) {
    const place = places.get(path);
    if (place?.kind === "file") archive.files.set(place.path, { size });
    if (place?.kind !== "data") continue;
    archive.collections.set(place.collection, (archive.collections.get(place.collection) ?? 0) + 1);
    archive.dataBytes += size;
  }
  return archive;
});

export interface ArchiveEntry {
  path: string;
  size: number;
  body: Stream.Stream<Uint8Array, SiteError>;
}

/** Takes one entry at a time, so an archive can be far larger than memory. */
export const writeArchive = (entries: Stream.Stream<ArchiveEntry, SiteError>, modified: Date) =>
  Stream.toReadableStreamEffect(
    Stream.unwrap(
      Effect.gen(function* () {
        const { readable, controller } = createTarPacker();
        // By now the response has started: breaking the stream is the only way to report a failure.
        const packing = pack(entries, modified, controller).pipe(
          Effect.onError((cause) => Effect.sync(() => controller.error(Cause.squash(cause)))),
        );
        // Ends with the stream, so whoever stops the download also stops the reading of documents.
        yield* Effect.forkScoped(packing);
        return Stream.fromReadableStream({
          evaluate: () =>
            readable.pipeThrough(
              new CompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>,
            ),
          onError: (cause) => new Unreadable({ cause }),
        });
      }),
    ),
  );

const pack = Effect.fnUntraced(function* (
  entries: Stream.Stream<ArchiveEntry, SiteError>,
  modified: Date,
  controller: ReturnType<typeof createTarPacker>["controller"],
) {
  yield* Stream.runForEach(
    entries,
    Effect.fnUntraced(function* ({ path, size, body }) {
      const entry = controller.add({ name: path, size, mtime: modified, type: "file" }).getWriter();
      yield* Stream.runForEach(body, (chunk) => certain(() => entry.write(chunk)));
      yield* certain(() => entry.close());
    }),
  );
  controller.finalize();
});
