/**
 * The site itself in the chat, for apps that show MCP Apps. It carries the site's files and data with
 * it rather than an address: many chats show no other addresses, and a private site has no public one.
 */
import type { Panel } from "@agent-kit/product/effect";
import { int, record, startsWith, withDefault } from "@agent-kit/product/effect/schema";
import { CLIENT_JS } from "@agent-sites/client";
import { findFile, MANIFEST_PATH, typeOf } from "@agent-sites/format";
import { Effect, Schema } from "effect";
import { Sites, type SiteWithRole, type Version } from "../../contracts.ts";
import { refuse } from "../../errors.ts";
import { readData } from "../../page-data.ts";
import { PREVIEW_HTML, PREVIEW_URI } from "../preview/generated/view.ts";
import type { PreviewFiles } from "../preview/shared.ts";
import { Agent, dataContext, openSite, siteInput, tool, untrusted } from "../tool.ts";

const MIME_TYPE = "text/html;profile=mcp-app";
/** All files of a preview together. They pass through the chat as one message. */
const MAX_BYTES = 3 * 1024 * 1024;

const versionInput = Schema.optional(
  int.check(Schema.isGreaterThan(0)).annotate({
    description: "Version to show. Default: the newest, including an unpublished draft.",
  }),
);

const ABOUT = { mimeType: MIME_TYPE, description: "Shows a site inside the chat." };

const page = (uri: string) => ({
  ...{ uri, mimeType: MIME_TYPE, text: PREVIEW_HTML },
  _meta: { ui: { prefersBorder: false } },
});

export const panel: Panel = {
  resource: { uri: PREVIEW_URI, name: "Site preview", ...ABOUT },
  contents: page(PREVIEW_URI),
};

/** Chats keep the address that a preview had when it was shown, and read it again. All get today's page. */
const EARLIER = /^ui:\/\/agent-sites\/preview(-[0-9a-f]{12}\.html)?$/;

export const earlierPreviews = {
  list: [],
  templates: [
    {
      name: "Site preview, as earlier chats know it",
      ...{ uriTemplate: "ui://agent-sites/{page}", ...ABOUT },
    },
  ],
  read: (uri: string) =>
    EARLIER.test(uri)
      ? Effect.succeed({ contents: [page(uri)] })
      : refuse("not_found", `Resource not found: ${uri}`),
};

/** Text before images, small before large, until it is too much. */
const filesOf = Effect.fnUntraced(function* (site: SiteWithRole, version: Version) {
  const sites = yield* Sites;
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
  yield* Effect.forEach(
    chosen,
    Effect.fnUntraced(function* ([path, entry]) {
      const bytes = yield* sites.unchecked.readFile(site.id, entry);
      const type = typeOf(path) ?? "application/octet-stream";
      files[path] = isText(path)
        ? { type, text: new TextDecoder().decode(bytes) }
        : { type, base64: toBase64(bytes) };
    }),
    { concurrency: 16, discard: true },
  );
  return { files, tooLarge };
});

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In parts, because a call takes only so many arguments.
  for (let at = 0; at < bytes.length; at += 8_192)
    binary += String.fromCharCode(...bytes.subarray(at, at + 8_192));
  return btoa(binary);
}

/** What the page would get from `/_sites/me` and `/_sites/data`, for the person in this chat. */
const answerPage = Effect.fnUntraced(function* (
  site: SiteWithRole,
  version: Version,
  path: string,
) {
  const url = new URL(path, site.url);
  if (url.pathname === "/_sites/me")
    return { signedIn: true, name: (yield* Agent).name, role: site.role };
  if (!url.pathname.startsWith("/_sites/data/"))
    return yield* refuse("not_found", "A preview has only the site's data.");
  return yield* readData(yield* dataContext(site, version), url);
});

export const previewTools = {
  preview_site: tool({
    name: "preview_site",
    title: "Show a site in the chat",
    description:
      "Show the person a working preview of a site right here in the chat, drafts included. Use it after creating or changing a site, or when they ask to see it. The preview shows the site's data but cannot change it. Apps that cannot show previews get the address instead.",
    scope: "read",
    opensPanel: true,
    kit: { actionVersion: 1 },
    input: {
      site: siteInput,
      version: versionInput,
      page: Schema.String.check(startsWith("/"))
        .annotate({
          description:
            'Path of the page to start on, for example "/days/". Default: the home page.',
        })
        .pipe(withDefault("/")),
    },
    output: Schema.Struct({
      site_id: Schema.String,
      version: Schema.Finite,
      page: Schema.String,
      address: Schema.String.annotate({ description: "Where the person can open this version." }),
    }),
    run: Effect.fnUntraced(function* ({ site: ref, version: number, page }) {
      const site = yield* openSite(ref);
      const version = yield* (yield* Sites).readVersion(site, number);
      const found = findFile(
        version.files,
        URL.parse(page, site.url)?.pathname ?? page,
        version.manifest.fallback,
      );
      if (!found || !typeOf(found.path)?.startsWith("text/html"))
        return yield* refuse("not_found", `Version ${version.number} has no page at ${page}.`);
      const live = version.number === site.liveVersion;
      const address = live ? site.url : site.draftUrl;
      const text = `Version ${version.number} of ${site.name}, ${live ? "which is live" : "a draft"}. If the person's app shows previews, they see it now with a button that opens the site, so do not repeat the address. Otherwise give them ${address}${live ? "" : ", which shows the newest draft to signed-in editors"}.`;
      return {
        text: untrusted("Site names are supplied by users.", text),
        data: { site_id: site.id, version: version.number, page, address },
      };
    }),
  }),

  load_preview: tool({
    name: "load_preview",
    title: "Load the preview",
    description:
      "Only for the preview that preview_site shows, which calls this by itself. Agents use read_files and query_data.",
    scope: "read",
    opensPanel: true,
    hidden: true,
    // Previews in chats from before 0.5 call it by its plain name, also through Kit.
    kit: { actionVersion: 2, panel: true },
    input: {
      site: siteInput,
      version: versionInput,
      path: Schema.optional(
        Schema.String.check(startsWith("/_sites/")).annotate({
          description: "What the page asks its own address for. Without it, the site's files.",
        }),
      ),
    },
    output: Schema.Struct({
      name: Schema.optional(Schema.String),
      files: Schema.optional(
        record(
          Schema.String,
          Schema.Struct({
            type: Schema.String,
            text: Schema.optional(Schema.String),
            base64: Schema.optional(Schema.String),
          }),
        ),
      ),
      fallback: Schema.optional(Schema.NullOr(Schema.String)),
      too_large: Schema.optional(Schema.Array(Schema.String)),
      status: Schema.optional(Schema.Finite),
      body: Schema.optional(Schema.String),
    }),
    run: Effect.fnUntraced(function* ({ site: ref, version: number, path }) {
      const site = yield* openSite(ref);
      const version = yield* (yield* Sites).readVersion(site, number);
      // Some chats hand the preview only the text, so the text has everything.
      const whole = <T>(data: T) => ({ text: JSON.stringify(data), data });
      if (path)
        return whole(
          yield* Effect.match(answerPage(site, version, path), {
            onSuccess: (body) => ({ status: 200, body: JSON.stringify(body) }),
            onFailure: ({ code, message }) => ({
              status: code === "not_found" ? 404 : 400,
              body: JSON.stringify({ error: { code, message } }),
            }),
          }),
        );
      const { files, tooLarge } = yield* filesOf(site, version);
      const fallback = version.manifest.fallback ?? null;
      return whole({ name: site.name, files, fallback, too_large: tooLarge });
    }),
  }),
};
