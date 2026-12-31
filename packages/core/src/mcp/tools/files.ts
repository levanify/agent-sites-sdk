import { int, withDefault } from "@agent-kit/product/effect/schema";
import { Effect, Result, Schema } from "effect";
import { type FileChange, type FileEntry, Sites, type Version } from "../../contracts.ts";
import { refuse, type SiteError } from "../../errors.ts";
import { find } from "../../search.ts";
import { openSite, siteInput, tool } from "../tool.ts";

/** Fits the result limits of every client we know of, together with the structured copy. */
const MAX_CHARS = 60_000;
const MAX_LINE = 2_000;
const CONTEXT_LINES = 2;
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|pdf|zip|gz|mp[34]|webm|wasm)$/i;

export const fileInput = Schema.Struct({
  path: Schema.String.annotate({
    description: 'Path from the site root, for example "index.html" or "img/map.png".',
  }),
  content: Schema.String.annotate({ description: "The whole file." }),
  encoding: Schema.optional(
    Schema.Literals(["text", "base64"]).annotate({
      description: '"base64" for a small binary file. Default "text".',
    }),
  ),
});

export const fileContent = ({
  path,
  content,
  encoding,
}: typeof fileInput.Type): Result.Result<string | Uint8Array, SiteError> =>
  encoding === "base64"
    ? Result.try({
        try: () => Uint8Array.from(atob(content), (char) => char.charCodeAt(0)),
        catch: () => refuse("invalid", `The content of ${path} is not valid base64.`),
      })
    : Result.succeed(content);

// One flat object rather than a union: several clients drop or mangle unions in tool schemas.
const changeInput = Schema.Struct({
  path: fileInput.fields.path,
  content: Schema.optional(
    Schema.String.annotate({ description: "Write the whole file, new or replaced." }),
  ),
  encoding: fileInput.fields.encoding,
  edits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        old_text: Schema.String.annotate({
          description: "Text in the current file. Must match exactly and occur exactly once.",
        }),
        new_text: Schema.String.annotate({
          description: "What to put in its place. Empty removes it.",
        }),
      }),
    )
      .check(Schema.isMinLength(1))
      .annotate({
        description: "Replace parts of an existing text file, in order. Best for small changes.",
      }),
  ),
  delete: Schema.optional(Schema.Literal(true).annotate({ description: "Remove the file." })),
});

function toChange({
  path,
  content,
  encoding,
  edits,
  ...rest
}: typeof changeInput.Type): Result.Result<FileChange, SiteError> {
  if ([content, edits, rest.delete].filter((part) => part !== undefined).length !== 1)
    return Result.fail(refuse("invalid", `Give ${path} exactly one of content, edits or delete.`));
  if (content !== undefined)
    return Result.map(fileContent({ path, content, encoding }), (written) => ({
      ...{ path, content: written },
    }));
  return Result.succeed(
    edits
      ? { path, edits: edits.map((edit) => ({ oldText: edit.old_text, newText: edit.new_text })) }
      : { path, delete: true },
  );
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

/** What one file has to show, or null for one that is no text. */
const excerptsOf = Effect.fnUntraced(function* (
  siteId: string,
  [path, entry]: [string, FileEntry],
  search: string | undefined,
) {
  const text = BINARY.test(path)
    ? null
    : decode(yield* (yield* Sites).unchecked.readFile(siteId, entry));
  if (text === null) return null;
  const lines = text.split("\n");
  const file: Excerpt = { path, start: 1, lines, total: lines.length };
  return search === undefined ? [file] : matches(file, search);
});

const shorten = (line: string) =>
  line.length > MAX_LINE
    ? `${line.slice(0, MAX_LINE)} [line cut here, ${line.length - MAX_LINE} more characters]`
    : line;

function choose(
  version: Version,
  paths: readonly string[] | undefined,
): Result.Result<[string, FileEntry][], SiteError> {
  if (!paths)
    return Result.succeed(Object.entries(version.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  return Result.all(
    paths.map((path): Result.Result<[string, FileEntry], SiteError> => {
      const entry = version.files[path];
      return entry
        ? Result.succeed([path, entry])
        : Result.fail(
            refuse("not_found", `There is no file "${path}" in version ${version.number}.`),
          );
    }),
  );
}

const fileOutput = Schema.Struct({
  path: Schema.String,
  start_line: Schema.Finite,
  end_line: Schema.Finite,
  total_lines: Schema.Finite,
  content: Schema.String,
});

export const fileTools = {
  read_files: tool({
    name: "read_files",
    title: "Read files",
    description:
      "Read or search the files of a site. Give paths to read those files, or search to find text in all of them (or in the given paths). With neither, reads every file in path order. Long results come in parts: call again with the next_offset you are given.",
    scope: "read",
    input: {
      site: siteInput,
      version: Schema.optional(
        int.check(Schema.isGreaterThan(0)).annotate({
          description: "Version to read. Default: the newest, including an unpublished draft.",
        }),
      ),
      paths: Schema.optional(
        Schema.Array(Schema.String).check(Schema.isMinLength(1)).annotate({
          description: 'Exact paths, for example ["index.html", "app.js"]. get_site lists them.',
        }),
      ),
      search: Schema.optional(
        Schema.String.check(Schema.isMaxCodePoints(500), Schema.isMinCodePoints(1)).annotate({
          description:
            "Plain text to find, ignoring case. Returns the matching lines with two lines around them. Not a regular expression.",
        }),
      ),
      offset: int
        .check(Schema.isGreaterThanOrEqualTo(0))
        .annotate({
          description:
            "Lines to skip, counted over the whole result. With one path and no search that is the line number minus 1.",
        })
        .pipe(withDefault(0)),
      limit: int
        .check(Schema.isGreaterThan(0))
        .annotate({ description: "Most lines to return." })
        .pipe(withDefault(5_000)),
    },
    output: Schema.Struct({
      version: Schema.Finite,
      files: Schema.Array(fileOutput),
      binary: Schema.Array(Schema.Struct({ path: Schema.String, size: Schema.Finite })),
      next_offset: Schema.NullOr(Schema.Finite).annotate({
        description: "Pass as offset to go on. Null at the end.",
      }),
    }),
    run: Effect.fnUntraced(function* ({
      site: ref,
      version: number,
      paths,
      search,
      offset,
      limit,
    }) {
      const site = yield* openSite(ref);
      const version = yield* (yield* Sites).readVersion(site, number);
      const files: (typeof fileOutput.Type)[] = [];
      const binary: { path: string; size: number }[] = [];
      let next: number | null = null;
      let passed = 0;
      let lines = 0;
      let chars = 0;
      const chosen = yield* Effect.fromResult(choose(version, paths));
      for (const file of chosen) {
        const found = yield* excerptsOf(site.id, file, search);
        if (!found) {
          // The page before this one went on up to the line at `offset`, past what stands before it.
          if (search === undefined && (passed > offset || offset === 0))
            binary.push({ path: file[0], size: file[1].size });
          continue;
        }
        for (const item of found) {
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
        if (next !== null) break;
      }
      const contents = [
        ...files.map(
          (file) =>
            `=== ${file.path} (lines ${file.start_line}-${file.end_line} of ${file.total_lines}) ===\n${file.content}`,
        ),
        ...binary.map((file) => `=== ${file.path} (binary, ${file.size} bytes, not shown) ===`),
      ];
      const text = [`Version ${version.number} of ${site.id}.`];
      if (!contents.length) text.push(offset ? "Nothing more at this offset." : "No match.");
      else text.push(...contents);
      if (next !== null)
        text.push(`There is more. Continue with offset ${next} and the same other arguments.`);
      return {
        text: text.join("\n\n"),
        data: { version: version.number, files, binary, next_offset: next },
      };
    }),
  }),

  edit_files: tool({
    name: "edit_files",
    title: "Edit files",
    description:
      "Change files of a site and save the result as a new draft version. Visitors see nothing until publish_site. All changes are saved together or not at all. Read the files first: base_version must be the newest version, or the call fails with a conflict so that nobody's work is overwritten. For a folder or large files use get_upload_link.",
    scope: "write",
    // Old versions stay, so nothing is lost.
    input: {
      site: siteInput,
      base_version: int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
        description: "The version you read and are changing. 0 for a site without files.",
      }),
      message: Schema.String.check(Schema.isMinCodePoints(1)).annotate({
        description: "What changed and why, in one line, for the people and agents who come next.",
      }),
      changes: Schema.Array(changeInput)
        .check(Schema.isMinLength(1))
        .annotate({ description: "One entry per file." }),
    },
    output: Schema.Struct({
      version: Schema.Finite,
      draft_url: Schema.String,
      live_version: Schema.NullOr(Schema.Finite),
      paths: Schema.Array(Schema.String).annotate({ description: "Files changed or deleted." }),
    }),
    run: Effect.fnUntraced(function* ({ site: ref, base_version, message, changes }, agent) {
      const site = yield* openSite(ref, "editor");
      const { number } = yield* (yield* Sites).commit(agent, site.id, {
        baseVersion: base_version,
        message,
        changes: yield* Effect.fromResult(Result.all(changes.map(toChange))),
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
    }),
  }),
};
