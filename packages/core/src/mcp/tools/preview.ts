/**
 * The site itself in the chat, for apps that show MCP Apps. It carries the site's files and data with
 * it rather than an address: many chats show no other addresses, and a private site has no public one.
 */
import { CLIENT_JS } from "@agent-sites/client";
import { MANIFEST_PATH } from "@agent-sites/format";
import {
  type McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { SiteWithRole, Version } from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import { findFile, typeOf } from "../../http/files.ts";
import { readData } from "../../http/site-data.ts";
import { PREVIEW_HTML, PREVIEW_URI } from "../preview/generated/view.ts";
import type { PreviewFiles } from "../preview/shared.ts";
import { type Call, dataContext, openSite, READ, siteInput, tool, untrusted } from "../tool.ts";

const MIME_TYPE = "text/html;profile=mcp-app";
/** All files of a preview together. They pass through the chat as one message. */
const MAX_BYTES = 3 * 1024 * 1024;

const versionInput = z
  .number()
  .int()
  .positive()
  .optional()
  .describe("Version to show. Default: the newest, including an unpublished draft.");

const ABOUT = { mimeType: MIME_TYPE, description: "Shows a site inside the chat." };

/** Chats keep the address that a preview had when it was shown, and read it again. All get today's page. */
const EARLIER = /^ui:\/\/agent-sites\/preview(-[0-9a-f]{12}\.html)?$/;

export function registerPreview(server: McpServer): void {
  const page = (uri: string) => ({
    contents: [
      {
        uri,
        mimeType: MIME_TYPE,
        text: PREVIEW_HTML,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  });
  server.registerResource("Site preview", PREVIEW_URI, ABOUT, () => page(PREVIEW_URI));
  server.registerResource(
    "Site preview, as earlier chats know it",
    new ResourceTemplate("ui://agent-sites/{page}", { list: undefined }),
    ABOUT,
    ({ href }) => {
      if (!EARLIER.test(href)) throw new ResourceNotFoundError(href);
      return page(href);
    },
  );
}

/** Text before images, small before large, until it is too much. */
async function filesOf({ context }: Call, site: SiteWithRole, version: Version) {
  const isText = (path: string) => /^text\/|json|javascript|svg/.test(typeOf(path) ?? "");
  const order = Object.entries(version.files)
    .filter(([path]) => path !== MANIFEST_PATH)
    .sort(([a, one], [b, two]) => Number(isText(b)) - Number(isText(a)) || one.size - two.size);
  const files: PreviewFiles = {
    "_sites/client.js": { type: "text/javascript", text: CLIENT_JS },
  };
  const chosen: typeof order = [];
  const tooLarge: string[] = [];
  let left = MAX_BYTES;
  for (const [path, entry] of order) {
    if (entry.size > left) tooLarge.push(path);
    else {
      left -= entry.size;
      chosen.push([path, entry]);
    }
  }
  await Promise.all(
    chosen.map(async ([path, entry]) => {
      const bytes = await context.services.sites.unchecked.readFile(site.id, entry);
      const type = typeOf(path) ?? "application/octet-stream";
      files[path] = isText(path)
        ? { type, text: new TextDecoder().decode(bytes) }
        : { type, base64: toBase64(bytes) };
    }),
  );
  return { files, tooLarge };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In parts, because a call takes only so many arguments.
  for (let at = 0; at < bytes.length; at += 8_192)
    binary += String.fromCharCode(...bytes.subarray(at, at + 8_192));
  return btoa(binary);
}

/** What the page would get from `/_sites/me` and `/_sites/data`, for the person in this chat. */
async function answerPage(call: Call, site: SiteWithRole, version: Version, path: string) {
  const url = new URL(path, site.url);
  try {
    if (url.pathname === "/_sites/me") {
      const body = { signedIn: true, name: call.agent.name, role: site.role };
      return { status: 200, body: JSON.stringify(body) };
    }
    if (!url.pathname.startsWith("/_sites/data/"))
      throw new SiteError("not_found", "A preview has only the site's data.");
    const ctx = await dataContext(call, site, version);
    const body = await readData(call.context.services.data, ctx, url);
    return { status: 200, body: JSON.stringify(body) };
  } catch (error) {
    if (!(error instanceof SiteError)) throw error;
    const { code, message } = error;
    return {
      status: code === "not_found" ? 404 : 400,
      body: JSON.stringify({ error: { code, message } }),
    };
  }
}

export const previewTools = {
  preview_site: tool({
    title: "Show a site in the chat",
    description:
      "Show the person a working preview of a site right here in the chat, drafts included. Use it after creating or changing a site, or when they ask to see it. The preview shows the site's data but cannot change it. Apps that cannot show previews get the address instead.",
    scope: "read",
    hints: READ,
    ui: { resourceUri: PREVIEW_URI, visibility: ["model"] },
    kit: { actionVersion: 1 },
    input: z.object({
      site: siteInput,
      version: versionInput,
      page: z
        .string()
        .startsWith("/")
        .default("/")
        .describe('Path of the page to start on, for example "/days/". Default: the home page.'),
    }),
    output: z.object({
      site_id: z.string(),
      version: z.number(),
      page: z.string(),
      address: z.string().describe("Where the person can open this version."),
    }),
    async run({ site: ref, version: number, page }, call) {
      const site = await openSite(call, ref);
      const version = await call.context.services.sites.readVersion(site, number);
      const found = findFile(version, new URL(page, site.url).pathname);
      if (!found || !typeOf(found.path)?.startsWith("text/html"))
        throw new SiteError("not_found", `Version ${version.number} has no page at ${page}.`);
      const live = version.number === site.liveVersion;
      const address = live ? site.url : site.draftUrl;
      const text = `Version ${version.number} of ${site.name}, ${live ? "which is live" : "a draft"}. If the person's app shows previews, they see it now with a button that opens the site, so do not repeat the address. Otherwise give them ${address}${live ? "" : ", which shows the newest draft to signed-in editors"}.`;
      return {
        text: untrusted("Site names are supplied by users.", text),
        data: { site_id: site.id, version: version.number, page, address },
      };
    },
  }),

  load_preview: tool({
    title: "Load the preview",
    description:
      "Only for the preview that preview_site shows, which calls this by itself. Agents use read_files and query_data.",
    scope: "read",
    hints: READ,
    ui: { resourceUri: PREVIEW_URI, visibility: ["app"] },
    // Previews in chats from before 0.5 call it by its plain name, also through Kit.
    kit: { actionVersion: 2, panel: true },
    input: z.object({
      site: siteInput,
      version: versionInput,
      path: z
        .string()
        .startsWith("/_sites/")
        .optional()
        .describe("What the page asks its own address for. Without it, the site's files."),
    }),
    output: z.object({
      name: z.string().optional(),
      files: z
        .record(
          z.string(),
          z.object({
            type: z.string(),
            text: z.string().optional(),
            base64: z.string().optional(),
          }),
        )
        .optional(),
      fallback: z.string().nullable().optional(),
      too_large: z.array(z.string()).optional(),
      status: z.number().optional(),
      body: z.string().optional(),
    }),
    async run({ site: ref, version: number, path }, call) {
      const site = await openSite(call, ref);
      const version = await call.context.services.sites.readVersion(site, number);
      // Some chats hand the preview only the text, so the text has everything.
      const whole = <T>(data: T) => ({ text: JSON.stringify(data), data });
      if (path) return whole(await answerPage(call, site, version, path));
      const { files, tooLarge } = await filesOf(call, site, version);
      const fallback = version.manifest.fallback ?? null;
      return whole({ name: site.name, files, fallback, too_large: tooLarge });
    },
  }),
};
