import { z } from "zod";
import type { FileChange, FileEntry, SiteWithRole, Version } from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import { find } from "../../search.ts";
import {
  type Call,
  openSite,
  READ,
  type RegisterTool,
  siteInput,
  tool,
  untrusted,
} from "../tool.ts";

/** Fits the result limits of every client we know of, together with the structured copy. */
const MAX_CHARS = 60_000;
const MAX_LINE = 2_000;
const CONTEXT_LINES = 2;
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|pdf|zip|gz|mp[34]|webm|wasm)$/i;

export const fileInput = z.strictObject({
  path: z.string().describe('Path from the site root, for example "index.html" or "img/map.png".'),
  content: z.string().describe("The whole file."),
  encoding: z
    .enum(["text", "base64"])
    .optional()
    .describe('"base64" for a small binary file. Default "text".'),
});

export function fileContent({ path, content, encoding }: z.output<typeof fileInput>) {
  if (encoding !== "base64") return content;
  try {
    return Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
  } catch {
    throw new SiteError("invalid", `The content of ${path} is not valid base64.`);
  }
}

// One flat object rather than a union: several clients drop or mangle unions in tool schemas.
const changeInput = z.strictObject({
  path: fileInput.shape.path,
  content: z.string().optional().describe("Write the whole file, new or replaced."),
  encoding: fileInput.shape.encoding,
  edits: z
    .array(
      z.strictObject({
        old_text: z
          .string()
          .describe("Text in the current file. Must match exactly and occur exactly once."),
        new_text: z.string().describe("What to put in its place. Empty removes it."),
      }),
    )
    .min(1)
    .optional()
    .describe("Replace parts of an existing text file, in order. Best for small changes."),
  delete: z.literal(true).optional().describe("Remove the file."),
});

function toChange({ path, content, encoding, edits, ...rest }: z.output<typeof changeInput>) {
  if ([content, edits, rest.delete].filter((part) => part !== undefined).length !== 1)
    throw new SiteError("invalid", `Give ${path} exactly one of content, edits or delete.`);
  if (content !== undefined)
    return { path, content: fileContent({ path, content, encoding }) } satisfies FileChange;
  if (edits)
    return {
      path,
      edits: edits.map((edit) => ({ oldText: edit.old_text, newText: edit.new_text })),
    } satisfies FileChange;
  return { path, delete: true } satisfies FileChange;
}

/** Consecutive lines of one file. `start` counts from 1. */
interface Excerpt {
  path: string;
  start: number;
  lines: string[];
  total: number;
}

function decode(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** The matching lines with a few around them; neighbouring matches share one excerpt. */
function* matches(file: Excerpt, search: string): Generator<Excerpt> {
  const needle = search.toLowerCase();
  let from = -1;
  let to = -1;
  const excerpt = () => ({ ...file, start: from + 1, lines: file.lines.slice(from, to) });
  for (const [index, line] of file.lines.entries()) {
    if (!find(line.toLowerCase(), needle, 1).length) continue;
    const start = Math.max(0, index - CONTEXT_LINES);
    if (from === -1 || start > to) {
      if (from !== -1) yield excerpt();
      from = start;
    }
    to = Math.min(file.lines.length, index + CONTEXT_LINES + 1);
  }
  if (from !== -1) yield excerpt();
}

async function* excerpts(
  { context }: Call,
  site: SiteWithRole,
  files: [string, FileEntry][],
  search: string | undefined,
): AsyncGenerator<Excerpt | { path: string; size: number }> {
  for (const [path, entry] of files) {
    const text = BINARY.test(path)
      ? null
      : decode(await context.services.sites.unchecked.readFile(site.id, entry));
    if (text === null) {
      if (search === undefined) yield { path, size: entry.size };
      continue;
    }
    const lines = text.split("\n");
    const file = { path, start: 1, lines, total: lines.length };
    if (search === undefined) yield file;
    else yield* matches(file, search);
  }
}

const shorten = (line: string) =>
  line.length > MAX_LINE
    ? `${line.slice(0, MAX_LINE)} [line cut here, ${line.length - MAX_LINE} more characters]`
    : line;

function choose(version: Version, paths: string[] | undefined): [string, FileEntry][] {
  if (!paths) return Object.entries(version.files).sort(([a], [b]) => (a < b ? -1 : 1));
  return paths.map((path) => {
    const entry = version.files[path];
    if (!entry)
      throw new SiteError("not_found", `There is no file "${path}" in version ${version.number}.`);
    return [path, entry];
  });
}

export const fileTools: RegisterTool[] = [
  tool({
    name: "read_files",
    title: "Read files",
    description:
      "Read or search the files of a site. Give paths to read those files, or search to find text in all of them (or in the given paths). With neither, reads every file in path order. Long results come in parts: call again with the next_offset you are given.",
    scope: "read",
    hints: READ,
    maxResultChars: 200_000,
    input: z.object({
      site: siteInput,
      version: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Version to read. Default: the newest, including an unpublished draft."),
      paths: z
        .array(z.string())
        .min(1)
        .optional()
        .describe('Exact paths, for example ["index.html", "app.js"]. get_site lists them.'),
      search: z
        .string()
        .max(500)
        .min(1)
        .optional()
        .describe(
          "Plain text to find, ignoring case. Returns the matching lines with two lines around them. Not a regular expression.",
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          "Lines to skip, counted over the whole result. With one path and no search that is the line number minus 1.",
        ),
      limit: z.number().int().positive().default(5_000).describe("Most lines to return."),
    }),
    output: z.object({
      version: z.number(),
      warning: z
        .string()
        .nullable()
        .describe("How to treat the files. Null on sites this person was added to."),
      files: z.array(
        z.object({
          path: z.string(),
          start_line: z.number(),
          end_line: z.number(),
          total_lines: z.number(),
          content: z.string(),
        }),
      ),
      binary: z.array(z.object({ path: z.string(), size: z.number() })),
      next_offset: z.number().nullable().describe("Pass as offset to go on. Null at the end."),
    }),
    async run({ site: ref, version: number, paths, search, offset, limit }, call) {
      const site = await openSite(call, ref);
      const version = await call.context.services.sites.readVersion(site, number);
      const files = [];
      const binary = [];
      let next: number | null = null;
      let passed = 0;
      let lines = 0;
      let chars = 0;
      for await (const item of excerpts(call, site, choose(version, paths), search)) {
        if ("size" in item) {
          if (passed >= offset) binary.push(item);
          continue;
        }
        const skip = Math.min(Math.max(offset - passed, 0), item.lines.length);
        const kept: string[] = [];
        for (const line of item.lines.slice(skip).map(shorten)) {
          if (lines === limit || chars + line.length > MAX_CHARS) {
            next = passed + skip + kept.length;
            break;
          }
          kept.push(line);
          lines++;
          chars += line.length + 1;
        }
        if (kept.length)
          files.push({
            path: item.path,
            start_line: item.start + skip,
            end_line: item.start + skip + kept.length - 1,
            total_lines: item.total,
            content: kept.join("\n"),
          });
        if (next !== null) break;
        passed += item.lines.length;
      }
      const contents = [
        ...files.map(
          (file) =>
            `=== ${file.path} (lines ${file.start_line}-${file.end_line} of ${file.total_lines}) ===\n${file.content}`,
        ),
        ...binary.map((file) => `=== ${file.path} (binary, ${file.size} bytes, not shown) ===`),
      ];
      const { warning } = call;
      const text = [`Version ${version.number} of ${site.id}.`];
      if (!contents.length) text.push(offset ? "Nothing more at this offset." : "No match.");
      else if (warning) text.push(untrusted(warning, contents.join("\n\n")));
      else text.push(...contents);
      if (next !== null)
        text.push(`There is more. Continue with offset ${next} and the same other arguments.`);
      return {
        text: text.join("\n\n"),
        data: { version: version.number, warning, files, binary, next_offset: next },
      };
    },
  }),

  tool({
    name: "edit_files",
    title: "Edit files",
    description:
      "Change files of a site and save the result as a new draft version. Visitors see nothing until publish_site. All changes are saved together or not at all. Read the files first: base_version must be the newest version, or the call fails with a conflict so that nobody's work is overwritten. For a folder or large files use get_upload_link.",
    scope: "write",
    // Old versions stay, so nothing is lost.
    hints: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    input: z.object({
      site: siteInput,
      base_version: z
        .number()
        .int()
        .min(0)
        .describe("The version you read and are changing. 0 for a site without files."),
      message: z
        .string()
        .min(1)
        .describe("What changed and why, in one line, for the people and agents who come next."),
      changes: z.array(changeInput).min(1).describe("One entry per file."),
    }),
    output: z.object({
      version: z.number(),
      draft_url: z.string(),
      live_version: z.number().nullable(),
      paths: z.array(z.string()).describe("Files changed or deleted."),
    }),
    async run({ site: ref, base_version, message, changes }, call) {
      const site = await openSite(call, ref, "editor");
      const { number } = await call.context.services.sites.commit(call.agent, site.id, {
        baseVersion: base_version,
        message,
        changes: changes.map(toChange),
      });
      const live = site.liveVersion
        ? `Visitors still see version ${site.liveVersion}.`
        : "The site is not published yet.";
      return {
        text: `Saved version ${number} as a draft: ${site.draftUrl} (opens for signed-in editors). ${live} Call publish_site to make version ${number} live. Use base_version ${number} for your next edit.`,
        data: {
          version: number,
          draft_url: site.draftUrl,
          live_version: site.liveVersion,
          paths: changes.map((change) => change.path),
        },
      };
    },
  }),
];
