/** Whole sites in and out: short-lived links for an agent's shell, exports and imports. */
import type { Principal } from "@agent-access/client";
import {
  ARCHIVE,
  type ArchivedDocument,
  type ArchiveInfo,
  type ArchivePlace,
  dataPath,
  FORMAT_VERSION,
  LIMITS,
  MANIFEST_PATH,
  type Manifest,
} from "@agent-sites/format";
import { Cause, Effect, Layer, Option, Result, Schema, Semaphore, Stream } from "effect";
import { requireScope } from "../actors.ts";
import {
  type AgentActor,
  Data,
  type DataContext,
  type FileEntry,
  Sites,
  Transfer,
  type TransferService,
  type UserActor,
} from "../contracts.ts";
import { first, run, sql } from "../db/sql.ts";
import { refuse, type SiteError } from "../errors.ts";
import { hashBytes, hashToken, newToken } from "../ids.ts";
import { Control, Settings } from "../ports.ts";
import { keep, recall } from "../standing.ts";
import { now, nowText } from "../time.ts";
import { asUser, People } from "../who.ts";
import { SiteAccess } from "./access.ts";
import { type Archive, type ArchiveEntry, openArchive, writeArchive } from "./archive.ts";
import { checkFiles, checkMessage, readManifest } from "./check.ts";
import { Trash } from "./trash.ts";
import { PARALLEL_UPLOADS, Versions } from "./versions.ts";

const LINK_MINUTES = 15;
/** A tar entry states its size first, so this much of a collection is held before it is sent. */
const PART_BYTES = 4 * 1024 * 1024;
/** Files on their way to storage at once. One file may be this large by itself. */
const HELD_BYTES = LIMITS.fileBytes;

type Person = AgentActor | UserActor;
/** The agent a link was made by, with what it could be let in by then. */
type Agent = Pick<AgentActor, "clientId" | "clientName" | "scopes" | "organization"> & {
  principals: Principal[];
};
type UploadInput = Parameters<TransferService["createUpload"]>[2];
interface DownloadInput {
  version: number;
  includeData: boolean;
}

const Info = Schema.Struct({
  format: Schema.Literal(FORMAT_VERSION),
  name: Schema.String,
  slug: Schema.String.check(Schema.isMaxLength(100)),
  version: Schema.Finite,
});
const readInfo = Schema.decodeUnknownResult(Info);

/** ISO 8601 in UTC, a day that exists. */
const Moment = Schema.String.check(
  Schema.isPattern(
    /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/,
  ),
);

const Line = Schema.Struct({
  id: Schema.String,
  data: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Moment,
  updatedAt: Moment,
  origin: Schema.Literals(["member", "agent", "visitor", "source", "import"]),
  outside: Schema.optionalKey(Schema.Boolean),
  source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(63))),
});
const readLine: (value: unknown) => Result.Result<ArchivedDocument, unknown> =
  Schema.decodeUnknownResult(Line);

interface LinkRow {
  site_id: string;
  person: string;
  agent: string | null;
  input: string;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

function* linesOf(
  path: string,
  bytes: Uint8Array,
): Generator<Result.Result<ArchivedDocument, SiteError>> {
  const decoder = new TextDecoder();
  for (let start = 0, line = 1; start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    yield Result.mapError(readLine(parseJson(decoder.decode(bytes.subarray(start, end)))), () =>
      refuse("invalid", `${path} line ${line} is not an exported document. Export the site again.`),
    );
    start = end + 1;
  }
}

/** One line at a time: parsed documents take several times the memory of their text. */
const readDocuments = (path: string, bytes: Uint8Array) =>
  Stream.suspend(() => Stream.fromIterable(linesOf(path, bytes), { chunkSize: 1 })).pipe(
    Stream.mapEffect(Effect.fromResult),
  );

/** All parts of a collection, one in memory at a time, in whatever order they are. */
const documentsOf = ({ entries }: Archive, collection: string) =>
  Stream.flatMap(entries, ({ place, bytes }) =>
    place.kind === "data" && place.collection === collection
      ? Stream.unwrap(
          Effect.map(bytes, (read) => readDocuments(dataPath(place.collection, place.part), read)),
        )
      : Stream.empty,
  );

const entryOf = (bytes: Uint8Array): Effect.Effect<FileEntry> =>
  Effect.map(hashBytes(bytes), (hash) => ({ hash, size: bytes.length }));

const isManifest = (place: ArchivePlace) => place.kind === "file" && place.path === MANIFEST_PATH;

const badLink = () =>
  refuse(
    "not_found",
    `This link was already used or has expired. Links last ${LINK_MINUTES} minutes; ask for a new one.`,
  );

const make = Effect.gen(function* () {
  const control = yield* Control;
  const config = yield* Settings;
  const people = yield* People;
  const access = yield* SiteAccess;
  const versions = yield* Versions;
  const { moveToTrash } = yield* Trash;
  const sites = yield* Sites;
  const data = yield* Data;

  const createLink = Effect.fnUntraced(function* (
    kind: "upload" | "download",
    actor: Person,
    siteId: string,
    input: UploadInput | DownloadInput,
  ) {
    const token = newToken(kind);
    const agent: Agent | null =
      actor.kind === "agent"
        ? {
            clientId: actor.clientId,
            clientName: actor.clientName,
            scopes: actor.scopes,
            organization: actor.organization,
            principals: actor.identity.principals,
          }
        : null;
    const at = yield* now;
    const expiresAt = new Date(at.getTime() + LINK_MINUTES * 60 * 1000).toISOString();
    yield* run(control, [
      sql`DELETE FROM transfers WHERE expires_at <= ${at.toISOString()}`,
      sql`INSERT INTO transfers (token_hash, site_id, kind, person, agent, input, expires_at)
        VALUES (${yield* hashToken(token)}, ${siteId}, ${kind},
          ${keep(people, actor.identity, at)}, ${agent && JSON.stringify(agent)},
          ${JSON.stringify(input)}, ${expiresAt})`,
    ]);
    return { url: `${config.appOrigin}/transfer/${token}`, expiresAt };
  });

  const findLink = Effect.fnUntraced(function* <Input>(kind: "upload" | "download", hash: string) {
    const row = yield* first<LinkRow>(
      control,
      sql`SELECT site_id, person, agent, input FROM transfers WHERE token_hash = ${hash}
        AND kind = ${kind} AND used_at IS NULL AND expires_at > ${yield* nowText}`,
    );
    if (!row) return yield* badLink();
    return {
      siteId: row.site_id,
      person: row.person,
      agent: row.agent === null ? null : (JSON.parse(row.agent) as Agent),
      input: JSON.parse(row.input) as Input,
    };
  });

  /** Whoever made the link, with what they may do now, which can be less than when they made it. */
  const whoMade = Effect.fnUntraced(function* ({
    person,
    agent,
  }: Pick<LinkRow, "person"> & { agent: Agent | null }) {
    const identity = yield* recall(people, person, yield* now);
    if (!identity)
      return yield* refuse(
        "forbidden",
        "Whoever made this link signed out or was removed, so it no longer works. Ask for a new one.",
      );
    if (!agent) return asUser(identity);
    // The person can do more than their agent, in other organizations and with what is theirs alone.
    const { principals, ...made } = agent;
    const its = new Set(principals);
    const narrowed = {
      ...identity,
      organizations: identity.organizations.filter(({ id }) => id === agent.organization),
      principals: identity.principals.filter((principal) => its.has(principal)),
    };
    return { ...asUser(narrowed), ...made, kind: "agent" } satisfies AgentActor;
  });

  /** Viewers get what visitors get: the live version, without data or site.json. */
  const downloadable = Effect.fnUntraced(function* (
    actor: Person,
    siteId: string,
    input: { version?: number | undefined; includeData: boolean },
  ) {
    const site = yield* sites.get(actor, siteId, input.includeData ? "editor" : "viewer");
    const version = yield* sites.readVersion(site, input.version);
    return { site, version };
  });

  /** Stores the `files` of an archive that are not `stored` yet, holding only a few at a time. */
  const storeFiles = Effect.fnUntraced(function* (
    { entries }: Archive,
    siteId: string,
    files: Map<string, FileEntry>,
    stored: Set<string> = new Set(),
  ) {
    const hashes = [...files.values()].map(({ hash }) => hash);
    const missing = new Set(hashes.filter((hash) => !stored.has(hash)));
    const announced = yield* versions.announceFiles(siteId, [...missing]);
    const room = yield* Semaphore.make(HELD_BYTES);
    yield* entries.pipe(
      Stream.mapEffect(
        Effect.fnUntraced(function* ({ place, bytes }) {
          const file = place.kind === "file" && files.get(place.path);
          if (!file || !missing.delete(file.hash)) return null;
          yield* room.take(file.size);
          return { ...file, content: yield* bytes };
        }),
      ),
      Stream.mapEffect(
        (file) =>
          file
            ? Effect.andThen(
                versions.storeFile(siteId, file.hash, file.content),
                room.release(file.size),
              )
            : Effect.void,
        { concurrency: PARALLEL_UPLOADS, unordered: true },
      ),
      Stream.runDrain,
    );
    return announced;
  });

  /** The documents of a collection as files of a few megabytes, one of them in memory at a time. */
  const partsOf = (ctx: DataContext, collection: string): Stream.Stream<ArchiveEntry, SiteError> =>
    Stream.suspend(() => {
      let part = 1;
      let lines: Uint8Array[] = [];
      let size = 0;
      const entry = (): ArchiveEntry => ({
        path: dataPath(collection, part),
        size,
        body: Stream.fromIterable(lines),
      });
      return data.exportAll(ctx, collection).pipe(
        Stream.flatMap((document) => {
          const line = new TextEncoder().encode(`${JSON.stringify(document)}\n`);
          const full = size + line.length > PART_BYTES ? entry() : null;
          if (full) {
            part++;
            lines = [];
            size = 0;
          }
          lines.push(line);
          size += line.length;
          return full ? Stream.succeed(full) : Stream.empty;
        }),
        Stream.concat(Stream.sync(entry)),
      );
    });

  const exportEntries = (
    info: Uint8Array,
    siteId: string,
    files: [string, FileEntry][],
    exported: { ctx: DataContext; collections: string[] } | null,
  ): Stream.Stream<ArchiveEntry, SiteError> =>
    Stream.succeed<ArchiveEntry>({
      path: ARCHIVE.info,
      size: info.length,
      body: Stream.succeed(info),
    }).pipe(
      Stream.concat(
        Stream.fromIterable(
          files.map(([path, entry]) => ({
            path: ARCHIVE.files + path,
            size: entry.size,
            body: Stream.fromEffect(versions.readFile(siteId, entry)),
          })),
        ),
      ),
      Stream.concat(
        exported
          ? Stream.flatMap(Stream.fromIterable(exported.collections), (collection) =>
              partsOf(exported.ctx, collection),
            )
          : Stream.empty,
      ),
    );

  const service: TransferService = {
    createUpload: Effect.fn("Transfer.createUpload")(function* (actor, siteId, input) {
      yield* Effect.fromResult(checkMessage(input.message));
      const site = yield* versions.openForCommit(actor, siteId, input.baseVersion);
      return yield* createLink("upload", actor, site.id, input);
    }),

    createDownload: Effect.fn("Transfer.createDownload")(function* (actor, siteId, input) {
      const { site, version } = yield* downloadable(actor, siteId, input);
      return yield* createLink("download", actor, site.id, {
        version: version.number,
        includeData: input.includeData,
      });
    }),

    receiveUpload: Effect.fn("Transfer.receiveUpload")(function* (token, readBody) {
      const hash = yield* hashToken(token);
      const link = yield* findLink<UploadInput>("upload", hash);
      const { siteId, input } = link;
      const uploader = yield* whoMade(link);
      yield* Effect.fromResult(requireScope(uploader, "write"));
      yield* access.open(uploader, siteId, "editor");
      const body = yield* readBody;
      const actor = yield* whoMade(link); // They may have been removed during a slow upload.
      // One statement both checks and claims, so of two uploads at once only one gets the link.
      const at = yield* nowText;
      const [claim] = yield* run(control, [
        sql`UPDATE transfers SET used_at = ${at}
          WHERE token_hash = ${hash} AND used_at IS NULL AND expires_at > ${at}`,
      ]);
      if (!claim?.changes) return yield* badLink();

      const { baseVersion, message } = input;
      const site = yield* versions.openForCommit(actor, siteId, baseVersion);
      const base = baseVersion ? yield* versions.version(site.id, baseVersion) : null;
      const current = Object.entries(base?.files ?? {});
      const kept = input.mode === "merge" ? current : [];

      // The whole result is checked before anything is stored.
      const archive = yield* openArchive(body);
      if (!archive.files.size)
        return yield* refuse("invalid", "The archive has no files that belong to a site.");
      yield* Effect.fromResult(checkFiles(new Map([...kept, ...archive.files])));
      let manifest = base?.manifest;
      const files = new Map<string, FileEntry>();
      yield* Stream.runForEach(
        archive.entries,
        Effect.fnUntraced(function* ({ place, bytes: read }) {
          if (place.kind !== "file") return;
          const bytes = yield* read;
          files.set(place.path, yield* entryOf(bytes));
          if (isManifest(place))
            manifest = yield* Effect.fromResult(readManifest(new TextDecoder().decode(bytes)));
        }),
      );
      const stored = new Set(current.map(([, entry]) => entry.hash));
      const announced = yield* storeFiles(archive, site.id, files, stored);
      return yield* versions.saveVersion(actor, site, {
        baseVersion,
        announced,
        message,
        manifest: manifest as Manifest, // checkFiles made sure that there is a site.json.
        files: new Map([...kept, ...files]),
      });
    }),

    sendDownload: Effect.fn("Transfer.sendDownload")(function* (token) {
      const link = yield* findLink<DownloadInput>("download", yield* hashToken(token));
      const { siteId, input } = link;
      const actor = yield* whoMade(link);
      const { site, version } = yield* downloadable(actor, siteId, input);
      const info = new TextEncoder().encode(
        JSON.stringify({
          format: FORMAT_VERSION,
          exportedAt: yield* nowText,
          name: site.name,
          slug: site.slug,
          version: version.number,
        } satisfies ArchiveInfo),
      );
      const files = Object.entries(version.files).sort(([a], [b]) => (a < b ? -1 : 1));
      const ctx: DataContext = {
        siteId: site.id,
        manifest: version.manifest,
        actor,
        membership: site.role,
      };
      // From what is stored, not from site.json: it may have stopped declaring some.
      const collections = input.includeData
        ? (yield* data.stats(ctx)).map((stats) => stats.collection).sort()
        : null;
      const archive = yield* writeArchive(
        exportEntries(info, site.id, files, collections && { ctx, collections }),
        new Date(version.createdAt),
      );
      return new Response(archive, {
        headers: {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="${site.slug}-v${version.number}.tar.gz"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }),

    importSite: Effect.fn("Transfer.importSite")(function* (actor, body, input) {
      yield* Effect.fromResult(requireScope(actor, "write"));
      const archive = yield* openArchive(body);

      // Everything that can be checked is checked before the site exists.
      if (!archive.files.has(MANIFEST_PATH))
        return yield* refuse(
          "invalid",
          `The archive has no ${MANIFEST_PATH}, so it is not a whole site. A viewer's download leaves it out; an editor's has it.`,
        );
      yield* Effect.fromResult(checkFiles(archive.files));
      if (archive.dataBytes > LIMITS.importDataBytes)
        return yield* refuse(
          "limit",
          `The documents in data/ are ${archive.dataBytes} bytes unpacked; an import can have at most ${LIMITS.importDataBytes}. The site's files are within their limit.`,
        );
      // Each of these takes another pass over the archive. Every part but the last is a full one, so
      // an export that is small enough cannot have more.
      const inParts = [...archive.collections]
        .filter(([, parts]) => parts > 1)
        .map(([name]) => name);
      if (inParts.length > LIMITS.importDataBytes / PART_BYTES)
        return yield* refuse("invalid", "The files in data/ are not as an export makes them.");
      const texts = { manifest: "", info: null as string | null };
      const files = new Map<string, FileEntry>();
      let count = 0;
      yield* Stream.runForEach(
        archive.entries,
        Effect.fnUntraced(function* ({ place, bytes: read }) {
          const bytes = yield* read;
          if (place.kind === "file") files.set(place.path, yield* entryOf(bytes));
          if (isManifest(place)) texts.manifest = new TextDecoder().decode(bytes);
          if (place.kind === "info") texts.info = new TextDecoder().decode(bytes);
          if (place.kind === "data")
            count += yield* Stream.runCount(
              readDocuments(dataPath(place.collection, place.part), bytes),
            );
        }),
      );
      const manifest = yield* Effect.fromResult(readManifest(texts.manifest));
      const about = texts.info === null ? null : readInfo(parseJson(texts.info));
      if (about && Result.isFailure(about))
        return yield* refuse(
          "invalid",
          `${ARCHIVE.info} is not from an export this server can read (format ${FORMAT_VERSION}).`,
        );
      const origin = about?.success;

      const site = yield* sites.create(actor, {
        name: input.name ?? origin?.name ?? manifest.name,
        organization: input.organization,
      });
      const filling = Effect.gen(function* () {
        const ctx: DataContext = { siteId: site.id, manifest, actor, membership: "owner" };
        const announced = yield* storeFiles(archive, site.id, files);
        yield* Stream.runForEach(
          archive.entries,
          Effect.fnUntraced(function* ({ place, bytes }) {
            if (place.kind !== "data" || inParts.includes(place.collection)) return;
            const path = dataPath(place.collection, place.part);
            yield* data.importAll(ctx, place.collection, readDocuments(path, yield* bytes));
          }),
        );
        for (const collection of inParts)
          yield* data.importAll(ctx, collection, documentsOf(archive, collection));
        yield* versions.saveVersion(actor, site, {
          baseVersion: 0,
          message: origin ? `Imported from ${origin.slug}, version ${origin.version}` : "Imported",
          ...{ manifest, files, announced },
        });
      });
      yield* Effect.catchCause(
        filling,
        Effect.fnUntraced(function* (cause) {
          yield* moveToTrash(actor, site.id);
          const known = Option.getOrNull(Cause.findErrorOption(cause));
          return yield* refuse(
            known?.code ?? "upstream",
            `The import failed and the unfinished site "${site.slug}" is in the trash. ${known?.message ?? "The server could not store it; try again."}`,
            { ...known?.details, trashedSiteId: site.id },
          );
        }),
      );
      yield* sites.unchecked.record(site.id, actor, "site.imported", {
        from: origin?.slug ?? null,
        documents: count,
      });
      return yield* access.open(actor, site.id);
    }),
  };
  return service;
});

export const transferLayer = Layer.effect(Transfer, make);
