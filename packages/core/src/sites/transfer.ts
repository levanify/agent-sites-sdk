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
import { z } from "zod";
import { asUser, requireScope } from "../actors.ts";
import type {
  AgentActor,
  DataContext,
  FileEntry,
  TransferService,
  UserActor,
} from "../contracts.ts";
import { first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashBytes, hashToken, newToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import { keep, recall } from "../standing.ts";
import { open } from "./access.ts";
import { type Archive, type ArchiveEntry, openArchive, writeArchive } from "./archive.ts";
import { checkFiles, checkMessage, readManifest } from "./check.ts";
import { moveToTrash } from "./trash.ts";
import {
  announceFiles,
  blobKey,
  openForCommit,
  PARALLEL_UPLOADS,
  saveVersion,
} from "./versions.ts";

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

const Info = z.object({
  format: z.literal(FORMAT_VERSION),
  name: z.string(),
  slug: z.string().max(100),
  version: z.number(),
});

const Line = z.object({
  id: z.string(),
  data: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  origin: z.enum(["member", "agent", "visitor", "source", "import"]),
  outside: z.boolean().optional(),
  source: z.string().max(63).optional(),
}) satisfies z.ZodType<ArchivedDocument>;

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

/** One line at a time: parsed documents take several times the memory of their text. */
function* readDocuments(path: string, bytes: Uint8Array): Generator<ArchivedDocument> {
  const decoder = new TextDecoder();
  for (let start = 0, line = 1; start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const document = Line.safeParse(parseJson(decoder.decode(bytes.subarray(start, end))));
    if (!document.success)
      throw new SiteError(
        "invalid",
        `${path} line ${line} is not an exported document. Export the site again.`,
      );
    yield document.data;
    start = end + 1;
  }
}

/** All parts of a collection, one in memory at a time, in whatever order they are. */
async function* documentsOf(archive: Archive, collection: string) {
  for await (const { place, bytes } of archive.entries())
    if (place.kind === "data" && place.collection === collection)
      yield* readDocuments(dataPath(place.collection, place.part), await bytes());
}

const entryOf = async (bytes: Uint8Array): Promise<FileEntry> => ({
  hash: await hashBytes(bytes),
  size: bytes.length,
});

const isManifest = (place: ArchivePlace) => place.kind === "file" && place.path === MANIFEST_PATH;

export function createTransfer(context: Context): TransferService {
  const { ports, config, people, services } = context;
  const { control } = ports;

  async function createLink(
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
    const now = ports.now();
    const expiresAt = new Date(now.getTime() + LINK_MINUTES * 60 * 1000).toISOString();
    await control.batch([
      sql`DELETE FROM transfers WHERE expires_at <= ${now.toISOString()}`,
      sql`INSERT INTO transfers (token_hash, site_id, kind, person, agent, input, expires_at)
        VALUES (${await hashToken(token)}, ${siteId}, ${kind},
          ${keep(people, actor.identity, now)}, ${agent && JSON.stringify(agent)},
          ${JSON.stringify(input)}, ${expiresAt})`,
    ]);
    return { url: `${config.appOrigin}/transfer/${token}`, expiresAt };
  }

  const badLink = () =>
    new SiteError(
      "not_found",
      `This link was already used or has expired. Links last ${LINK_MINUTES} minutes; ask for a new one.`,
    );

  async function findLink<Input>(kind: "upload" | "download", hash: string) {
    const row = await first<LinkRow>(
      control,
      sql`SELECT site_id, person, agent, input FROM transfers WHERE token_hash = ${hash}
        AND kind = ${kind} AND used_at IS NULL AND expires_at > ${ports.now().toISOString()}`,
    );
    if (!row) throw badLink();
    return {
      siteId: row.site_id,
      person: row.person,
      agent: row.agent === null ? null : (JSON.parse(row.agent) as Agent),
      input: JSON.parse(row.input) as Input,
    };
  }

  /** Whoever made the link, with what they may do now, which can be less than when they made it. */
  async function whoMade({ person, agent }: Pick<LinkRow, "person"> & { agent: Agent | null }) {
    const identity = await recall(people, person, ports.now());
    if (!identity)
      throw new SiteError(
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
  }

  /** Viewers get what visitors get: the live version, without data or site.json. */
  async function downloadable(
    actor: Person,
    siteId: string,
    input: { version?: number | undefined; includeData: boolean },
  ) {
    const { sites } = services;
    const site = await sites.get(actor, siteId, input.includeData ? "editor" : "viewer");
    const version = await sites.readVersion(site, input.version);
    return { site, version };
  }

  async function* fileBody(siteId: string, entry: { hash: string; size: number }) {
    yield await services.sites.unchecked.readFile(siteId, entry);
  }

  /** Stores the `files` of an archive that are not `stored` yet, holding only a few at a time. */
  async function storeFiles(
    archive: Archive,
    siteId: string,
    files: Map<string, FileEntry>,
    stored: Set<string> = new Set(),
  ) {
    const hashes = [...files.values()].map(({ hash }) => hash);
    const missing = new Set(hashes.filter((hash) => !stored.has(hash)));
    const announced = await announceFiles(context, siteId, [...missing]);
    const sending = new Set<Promise<void>>();
    let held = 0;
    for await (const { place, bytes } of archive.entries()) {
      const file = place.kind === "file" && files.get(place.path);
      if (!file || !missing.delete(file.hash)) continue;
      const { hash, size } = file;
      while (sending.size && (sending.size >= PARALLEL_UPLOADS || held + size > HELD_BYTES))
        await Promise.race(sending);
      held += size;
      const sent = ports.blobs.put(blobKey(siteId, hash), await bytes()).then(() => {
        held -= size;
        sending.delete(sent);
      });
      sent.catch(() => {}); // Reported by the next race, or by the end.
      sending.add(sent);
    }
    await Promise.all(sending);
    return announced;
  }

  async function* exportEntries(
    info: Uint8Array,
    siteId: string,
    files: [string, FileEntry][],
    data: { ctx: DataContext; collections: string[] } | null,
  ): AsyncGenerator<ArchiveEntry> {
    yield { path: ARCHIVE.info, size: info.length, body: [info] };
    for (const [path, entry] of files)
      yield { path: ARCHIVE.files + path, size: entry.size, body: fileBody(siteId, entry) };
    if (!data) return;
    for (const collection of data.collections) {
      let part = 1;
      let body: Uint8Array[] = [];
      let size = 0;
      const entry = () => ({
        path: dataPath(collection, part),
        size,
        body,
      });
      for await (const document of services.data.exportAll(data.ctx, collection)) {
        const line = new TextEncoder().encode(`${JSON.stringify(document)}\n`);
        if (size + line.length > PART_BYTES) {
          yield entry();
          part++;
          body = [];
          size = 0;
        }
        body.push(line);
        size += line.length;
      }
      yield entry();
    }
  }

  return {
    async createUpload(actor, siteId, input) {
      checkMessage(input.message);
      const site = await openForCommit(context, actor, siteId, input.baseVersion);
      return createLink("upload", actor, site.id, input);
    },

    async createDownload(actor, siteId, input) {
      const { site, version } = await downloadable(actor, siteId, input);
      return createLink("download", actor, site.id, {
        version: version.number,
        includeData: input.includeData,
      });
    },

    async receiveUpload(token, readBody) {
      const hash = await hashToken(token);
      const link = await findLink<UploadInput>("upload", hash);
      const { siteId, input } = link;
      const uploader = await whoMade(link);
      requireScope(uploader, "write");
      await open(context, uploader, siteId, "editor");
      const body = await readBody();
      const actor = await whoMade(link); // They may have been removed during a slow upload.
      // One statement both checks and claims, so of two uploads at once only one gets the link.
      const now = ports.now().toISOString();
      const [claim] = await control.batch([
        sql`UPDATE transfers SET used_at = ${now}
          WHERE token_hash = ${hash} AND used_at IS NULL AND expires_at > ${now}`,
      ]);
      if (!claim?.changes) throw badLink();

      const { baseVersion, message } = input;
      const site = await openForCommit(context, actor, siteId, baseVersion);
      const base = baseVersion
        ? await services.sites.unchecked.version(site.id, baseVersion)
        : null;
      const current = Object.entries(base?.files ?? {});
      const kept = input.mode === "merge" ? current : [];

      // The whole result is checked before anything is stored.
      const archive = await openArchive(body);
      if (!archive.files.size)
        throw new SiteError("invalid", "The archive has no files that belong to a site.");
      checkFiles(new Map([...kept, ...archive.files]));
      let manifest = base?.manifest;
      const files = new Map<string, FileEntry>();
      for await (const { place, bytes: read } of archive.entries()) {
        if (place.kind !== "file") continue;
        const bytes = await read();
        files.set(place.path, await entryOf(bytes));
        if (isManifest(place)) manifest = readManifest(new TextDecoder().decode(bytes));
      }
      const stored = new Set(current.map(([, entry]) => entry.hash));
      const announced = await storeFiles(archive, site.id, files, stored);
      return saveVersion(context, actor, site, {
        baseVersion,
        announced,
        message,
        manifest: manifest as Manifest, // checkFiles made sure that there is a site.json.
        files: new Map([...kept, ...files]),
      });
    },

    async sendDownload(token) {
      const link = await findLink<DownloadInput>("download", await hashToken(token));
      const { siteId, input } = link;
      const actor = await whoMade(link);
      const { site, version } = await downloadable(actor, siteId, input);
      const info = new TextEncoder().encode(
        JSON.stringify({
          format: FORMAT_VERSION,
          exportedAt: ports.now().toISOString(),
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
        ? (await services.data.stats(ctx)).map((stats) => stats.collection).sort()
        : null;
      const stream = writeArchive(
        exportEntries(info, site.id, files, collections && { ctx, collections }),
        new Date(version.createdAt),
      );
      return new Response(stream, {
        headers: {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="${site.slug}-v${version.number}.tar.gz"`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },

    async importSite(actor, body, input) {
      requireScope(actor, "write");
      const archive = await openArchive(body);

      // Everything that can be checked is checked before the site exists.
      if (!archive.files.has(MANIFEST_PATH))
        throw new SiteError(
          "invalid",
          `The archive has no ${MANIFEST_PATH}, so it is not a whole site. A viewer's download leaves it out; an editor's has it.`,
        );
      checkFiles(archive.files);
      if (archive.dataBytes > LIMITS.importDataBytes)
        throw new SiteError(
          "limit",
          `The documents in data/ are ${archive.dataBytes} bytes unpacked; an import can have at most ${LIMITS.importDataBytes}. The site's files are within their limit.`,
        );
      // Each of these takes another pass over the archive. Every part but the last is a full one, so
      // an export that is small enough cannot have more.
      const inParts = [...archive.collections]
        .filter(([, parts]) => parts > 1)
        .map(([name]) => name);
      if (inParts.length > LIMITS.importDataBytes / PART_BYTES)
        throw new SiteError("invalid", "The files in data/ are not as an export makes them.");
      const texts = { manifest: "", info: null as string | null };
      const files = new Map<string, FileEntry>();
      let count = 0;
      for await (const { place, bytes: read } of archive.entries()) {
        const bytes = await read();
        if (place.kind === "file") files.set(place.path, await entryOf(bytes));
        if (isManifest(place)) texts.manifest = new TextDecoder().decode(bytes);
        if (place.kind === "info") texts.info = new TextDecoder().decode(bytes);
        if (place.kind === "data")
          for (const _ of readDocuments(dataPath(place.collection, place.part), bytes)) count++;
      }
      const manifest = readManifest(texts.manifest);
      const about = texts.info === null ? null : Info.safeParse(parseJson(texts.info));
      if (about && !about.success)
        throw new SiteError(
          "invalid",
          `${ARCHIVE.info} is not from an export this server can read (format ${FORMAT_VERSION}).`,
        );
      const origin = about?.data;

      const site = await services.sites.create(actor, {
        name: input.name ?? origin?.name ?? manifest.name,
        organization: input.organization,
      });
      try {
        const ctx: DataContext = { siteId: site.id, manifest, actor, membership: "owner" };
        const announced = await storeFiles(archive, site.id, files);
        for await (const { place, bytes } of archive.entries())
          if (place.kind === "data" && !inParts.includes(place.collection)) {
            const documents = readDocuments(dataPath(place.collection, place.part), await bytes());
            await services.data.importAll(ctx, place.collection, documents);
          }
        for (const collection of inParts)
          await services.data.importAll(ctx, collection, documentsOf(archive, collection));
        await saveVersion(context, actor, site, {
          baseVersion: 0,
          message: origin ? `Imported from ${origin.slug}, version ${origin.version}` : "Imported",
          ...{ manifest, files, announced },
        });
      } catch (error) {
        await moveToTrash(context, actor, site.id);
        const known = error instanceof SiteError;
        throw new SiteError(
          known ? error.code : "upstream",
          `The import failed and the unfinished site "${site.slug}" is in the trash. ${known ? error.message : "The server could not store it; try again."}`,
          { ...(known ? error.details : {}), trashedSiteId: site.id },
        );
      }
      await services.sites.unchecked.record(site.id, actor, "site.imported", {
        from: origin?.slug ?? null,
        documents: count,
      });
      return open(context, actor, site.id);
    },
  };
}
