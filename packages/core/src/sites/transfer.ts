/** Whole sites in and out: short-lived links for an agent's shell, exports and imports. */
import {
  ARCHIVE,
  type ArchivedDocument,
  type ArchiveInfo,
  FORMAT_VERSION,
  MANIFEST_PATH,
  type Manifest,
  parseManifest,
} from "@agent-sites/format";
import { z } from "zod";
import { atLeast, requireScope } from "../actors.ts";
import type { AgentActor, TransferService, UserActor } from "../contracts.ts";
import { first, sql } from "../db/sql.ts";
import { SiteError } from "../errors.ts";
import { hashToken, newToken } from "../ids.ts";
import type { Context } from "../platform.ts";
import { open } from "./access.ts";
import { type ArchiveEntry, CONTENT_BYTES, readArchive, writeArchive } from "./archive.ts";
import { moveToTrash } from "./trash.ts";

const LINK_MINUTES = 15;

type Person = AgentActor | UserActor;
type UploadInput = Parameters<TransferService["createUpload"]>[2];
interface DownloadInput {
  version: number;
  includeData: boolean;
}

const Info = z.object({
  format: z.literal(FORMAT_VERSION),
  name: z.string(),
  slug: z.string(),
  version: z.number(),
});

const Line = z.object({
  id: z.string(),
  data: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  origin: z.enum(["member", "agent", "visitor", "source", "import"]),
  outside: z.boolean().optional(),
}) satisfies z.ZodType<ArchivedDocument>;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** One line at a time: parsed documents take several times the memory of their text. */
function* readDocuments(collection: string, bytes: Uint8Array): Generator<ArchivedDocument> {
  const decoder = new TextDecoder();
  for (let start = 0, line = 1; start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    const document = Line.safeParse(parseJson(decoder.decode(bytes.subarray(start, end))));
    if (!document.success)
      throw new SiteError(
        "invalid",
        `${ARCHIVE.data}${collection}.jsonl line ${line} is not an exported document. Export the site again.`,
      );
    yield document.data;
    start = end + 1;
  }
}

export function createTransfer(context: Context): TransferService {
  const { ports, config, services } = context;
  const { control } = ports;

  async function createLink(
    kind: "upload" | "download",
    actor: Person,
    siteId: string,
    input: UploadInput | DownloadInput,
  ) {
    const token = newToken(kind);
    const now = ports.now();
    const expiresAt = new Date(now.getTime() + LINK_MINUTES * 60 * 1000).toISOString();
    await control.batch([
      sql`DELETE FROM transfers WHERE expires_at <= ${now.toISOString()}`,
      sql`INSERT INTO transfers (token_hash, site_id, kind, actor, input, expires_at)
        VALUES (${await hashToken(token)}, ${siteId}, ${kind}, ${JSON.stringify(actor)},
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
    const row = await first<{ site_id: string; actor: string; input: string }>(
      control,
      sql`SELECT site_id, actor, input FROM transfers WHERE token_hash = ${hash}
        AND kind = ${kind} AND used_at IS NULL AND expires_at > ${ports.now().toISOString()}`,
    );
    if (!row) throw badLink();
    return {
      siteId: row.site_id,
      actor: JSON.parse(row.actor) as Person,
      input: JSON.parse(row.input) as Input,
    };
  }

  /** Viewers get what visitors get: the live version, without data or site.json. */
  async function downloadable(
    actor: Person,
    siteId: string,
    input: { version?: number; includeData: boolean },
  ) {
    const site = await services.sites.get(actor, siteId, input.includeData ? "editor" : "viewer");
    const editor = atLeast(site.role, "editor");
    const number = input.version ?? (editor ? site.draftVersion : site.liveVersion);
    if (!number)
      throw new SiteError("not_found", "This site has nothing to download yet. Publish it first.");
    if (!editor && number !== site.liveVersion)
      throw new SiteError(
        "not_found",
        "Only editors can download a version that is not the live one.",
      );
    const version = await services.sites.version(site.id, number);
    // site.json names the data sources, which visitors cannot see either.
    if (!editor) delete version.files[MANIFEST_PATH];
    return { site, version };
  }

  async function* fileBody(siteId: string, entry: { hash: string; size: number }) {
    yield await services.sites.readFile(siteId, entry);
  }

  async function dataEntries(
    actor: Person,
    siteId: string,
    manifest: Manifest,
  ): Promise<ArchiveEntry[]> {
    const role = await services.sites.membership(siteId, actor.userId);
    const entries: ArchiveEntry[] = [];
    let total = 0;
    for (const collection of Object.keys(manifest.collections).sort()) {
      const body: Uint8Array[] = [];
      let size = 0;
      for await (const document of services.data.exportAll(
        { siteId, manifest, actor, role },
        collection,
      )) {
        const line = new TextEncoder().encode(`${JSON.stringify(document)}\n`);
        body.push(line);
        size += line.length;
        // writeArchive refuses it; no need to hold the rest in memory first.
        if (total + size > CONTENT_BYTES) break;
      }
      total += size;
      entries.push({ path: `${ARCHIVE.data}${collection}.jsonl`, size, body });
      if (total > CONTENT_BYTES) break;
    }
    return entries;
  }

  return {
    async createUpload(actor, siteId, input) {
      requireScope(actor, "write");
      const site = await open(context, actor, siteId, "editor");
      if (site.draftVersion !== input.baseVersion)
        throw new SiteError(
          "conflict",
          `The newest version is ${site.draftVersion}, not ${input.baseVersion}. Bring your folder up to date with it, then ask for a link again.`,
          { currentVersion: site.draftVersion },
        );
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
      const { siteId, actor, input } = await findLink<UploadInput>("upload", hash);
      await open(context, actor, siteId, "editor");
      const body = await readBody();
      // One statement both checks and claims, so of two uploads at once only one gets the link.
      const now = ports.now().toISOString();
      const [claim] = await control.batch([
        sql`UPDATE transfers SET used_at = ${now}
          WHERE token_hash = ${hash} AND used_at IS NULL AND expires_at > ${now}`,
      ]);
      if (!claim?.changes) throw badLink();
      const { files } = await readArchive(body);
      return services.sites.commit(actor, siteId, {
        baseVersion: input.baseVersion,
        message: input.message,
        replaceAll: input.mode === "replace",
        changes: [...files].map(([path, content]) => ({ path, content })),
      });
    },

    async sendDownload(token) {
      const { siteId, actor, input } = await findLink<DownloadInput>(
        "download",
        await hashToken(token),
      );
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
      const stream = writeArchive(
        [
          { path: ARCHIVE.info, size: info.length, body: [info] },
          ...files.map(([path, entry]) => ({
            path: ARCHIVE.files + path,
            size: entry.size,
            body: fileBody(site.id, entry),
          })),
          ...(input.includeData ? await dataEntries(actor, site.id, version.manifest) : []),
        ],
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

    async importSite(actor, archive, input) {
      requireScope(actor, "write");
      const { files, info, data } = await readArchive(archive);

      // Everything that can be checked is checked before the site exists.
      const manifestFile = files.get(MANIFEST_PATH);
      if (!manifestFile)
        throw new SiteError(
          "invalid",
          `The archive has no ${MANIFEST_PATH}, so it is not a whole site. A viewer's download leaves it out; an editor's has it.`,
        );
      const parsed = parseManifest(new TextDecoder().decode(manifestFile));
      if (!parsed.ok)
        throw new SiteError("invalid", parsed.problems.join("\n"), { problems: parsed.problems });
      const { manifest } = parsed;
      const about = info && Info.safeParse(parseJson(new TextDecoder().decode(info)));
      if (about && !about.success)
        throw new SiteError(
          "invalid",
          `${ARCHIVE.info} is not from an export this server can read (format ${FORMAT_VERSION}).`,
        );
      const origin = about?.data;
      let count = 0;
      for (const [collection, bytes] of data) {
        if (!Object.hasOwn(manifest.collections, collection))
          throw new SiteError(
            "invalid",
            `The archive has data for "${collection}", which ${MANIFEST_PATH} does not declare.`,
          );
        for (const _ of readDocuments(collection, bytes)) count++;
      }

      const site = await services.sites.create(actor, {
        name: input.name ?? origin?.name ?? manifest.name,
      });
      try {
        await services.sites.commit(actor, site.id, {
          baseVersion: 0,
          message: origin ? `Imported from ${origin.slug}, version ${origin.version}` : "Imported",
          changes: [...files].map(([path, content]) => ({ path, content })),
        });
        for (const [collection, bytes] of data)
          await services.data.importAll(
            { siteId: site.id, manifest, actor, role: "owner" },
            collection,
            [...readDocuments(collection, bytes)],
          );
      } catch (error) {
        await moveToTrash(context, actor, site.id);
        const known = error instanceof SiteError;
        throw new SiteError(
          known ? error.code : "upstream",
          `The import failed and the unfinished site "${site.slug}" is in the trash. ${known ? error.message : "The server could not store it; try again."}`,
          { ...(known ? error.details : {}), trashedSiteId: site.id },
        );
      }
      await services.sites.record(site.id, actor, "site.imported", {
        from: origin?.slug ?? null,
        documents: count,
      });
      return open(context, actor, site.id);
    },
  };
}
