/**
 * The Agent Sites format, version 1.
 *
 * A site is a folder of static files with a `site.json` at its root. `site.json` declares what the
 * host must provide: collections of JSON documents, who may touch them, and data the host fetches
 * on a schedule. Nothing here names a cloud or an agent. That is what makes a site portable.
 */
import { explain, reading, record, urlOf, withDefault } from "@agent-kit/product/effect/schema";
import { Result, Schema } from "effect";
import { knownJson, parseJson } from "./json.ts";
import { type DocumentSchema, isObject, schemaProblems } from "./schema.ts";
import { Work } from "./work.ts";

export {
  ARCHIVE,
  type ArchiveLayout,
  type ArchivePlace,
  archiveLayout,
  dataPath,
  isArchiveJunk,
  MANIFEST_PATH,
} from "./archive.ts";
export { knownJson, parseJson } from "./json.ts";
export { type FoundPath, findFile, findPath } from "./paths.ts";
export { type DocumentSchema, schemaValidator } from "./schema.ts";
export { typeOf } from "./types.ts";
export { TooMuchWork, Work } from "./work.ts";

export const FORMAT_VERSION = 1;

/** Published limits. Every host enforces the same numbers, so a site that fits one fits all. */
export const LIMITS = {
  filesPerSite: 2_000,
  fileBytes: 10 * 1024 * 1024,
  /** All files of one version, unpacked. Small enough to hold in a Worker's 128 MB of memory. */
  siteBytes: 50 * 1024 * 1024,
  /** A .tar.gz sent to a host, compressed. An export is never refused, whatever its size. */
  archiveBytes: 60 * 1024 * 1024,
  /** Documents in an archive being imported, unpacked, on top of `siteBytes` of files. */
  importDataBytes: 50 * 1024 * 1024,
  manifestBytes: 200 * 1024,
  pathLength: 300,
  collections: 50,
  documentBytes: 256 * 1024,
  documentsPerSite: 100_000,
  writesPerBatch: 100,
  /** Top-level fields of a document that can be filtered or sorted on. The rest are only stored. */
  indexedFields: 20,
  /** Filters and sorts compare at most this many characters of a string. */
  indexedStringLength: 200,
  filtersPerQuery: 5,
  valuesPerInFilter: 20,
  pageSize: 200,
  sources: 20,
  headersPerSource: 20,
  sourceResponseBytes: 5 * 1024 * 1024,
  sourceRows: 2_000,
  sourceTimeoutMs: 15_000,
  /** Shortest time between two scheduled refreshes of one source. */
  sourceMinIntervalMinutes: 5,
} as const;

/**
 * Who may do something to a collection. A small closed set, so an agent cannot write a rule that is
 * subtly wrong. Ordered from most to least open. Editors and owners always pass every rule.
 *
 * - `anyone`: whoever can open the site, signed in or not
 * - `signed-in`: whoever can open the site and is signed in
 * - `viewer`: people the site is shared with, in any role
 * - `author`: the person who created that document (for `create`, same as `anyone`)
 * - `editor`: editors and owners
 */
const LEVELS = ["anyone", "signed-in", "viewer", "author", "editor"] as const;
export const AccessLevel = Schema.Literals(LEVELS);
export type AccessLevel = typeof AccessLevel.Type;

const max = (length: number) => Schema.String.check(Schema.isMaxLength(length));
const matching = (pattern: RegExp, message?: string) =>
  Schema.String.check(Schema.isPattern(pattern, message ? { message } : {}));

const name = matching(
  /^[a-z][a-z0-9_-]{0,62}$/,
  "use lowercase letters, digits, - and _, starting with a letter",
);

/** `localhost`, IP addresses and ports are refused here; the fetcher checks again at run time. */
const host = matching(
  /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  'use a bare public host name such as "tile.openstreetmap.org"',
);

const level = AccessLevel.pipe(withDefault("editor"));
/** Anything left out is open to editors only. */
export const Access = Schema.Struct({ read: level, create: level, update: level, delete: level });
export type Access = typeof Access.Type;
const EDITORS: Access = { read: "editor", create: "editor", update: "editor", delete: "editor" };

const Collection = Schema.Struct({
  description: Schema.optional(max(500)),
  /** What every document must look like. `schemaProblems` says whether it can be used. */
  schema: Schema.optional(
    Schema.declare((given: unknown): given is DocumentSchema => given !== undefined),
  ),
  access: Access.pipe(withDefault(EDITORS)),
});
export type Collection = typeof Collection.Type;

/** `{{secret:NAME}}` in a header value is filled in by the host and never reaches the site. */
export const SECRET_REFERENCE = /\{\{secret:([A-Z][A-Z0-9_]{0,62})\}\}/g;

const isShort = Schema.isMaxLength(2_000);
export const Source = Schema.Struct({
  description: Schema.optional(max(500)),
  url: urlOf(/^https$/, "use an https:// URL").check(isShort),
  headers: record(matching(/^[A-Za-z0-9-]+$/), max(2_000))
    .check(
      Schema.makeFilter(
        (headers) =>
          Object.keys(headers).length <= LIMITS.headersPerSource ||
          `a source sends at most ${LIMITS.headersPerSource} headers. Remove some`,
      ),
    )
    .pipe(withDefault({})),
  /** Five-field cron. Leave out to refresh only on request. */
  schedule: Schema.optional(max(100)),
  timezone: max(64).pipe(withDefault("UTC")),
  /** Collection that receives the result. Must be declared in `collections`. */
  into: name,
  /**
   * `snapshot` stores the whole JSON response as one document with id `latest`.
   * `rows` stores each element of the array at `items` as its own document.
   */
  mode: Schema.Literals(["snapshot", "rows"]).pipe(withDefault("snapshot")),
  /** Dot path to the array, for example `data.results`. Empty means the response is the array. */
  items: max(200).pipe(withDefault("")),
  /** Dot path inside one element that gives the document id. Required for `rows`. */
  key: Schema.optional(max(200)),
  /** New field name -> dot path inside one element. Left out, the element is stored as it is. */
  fields: Schema.optional(
    record(matching(/^([a-z][a-z0-9_-]{0,62}|[A-Za-z][A-Za-z0-9_]{0,62})$/), max(200)),
  ),
  /** With `rows`: delete documents that this refresh did not return. */
  prune: Schema.Boolean.pipe(withDefault(true)),
}).check(
  Schema.makeFilter(
    ({ mode, key }) =>
      mode !== "rows" ||
      !!key || {
        path: ["key"],
        issue: 'mode "rows" needs "key", the path of the value that identifies each row',
      },
  ),
);
export type Source = typeof Source.Type;

/** Steps of checking all schemas of one site.json, about 0.2 s. A write has more, see core. */
const SCHEMA_WORK = 20_000_000;

function schemasIn(collections: Readonly<Record<string, Collection>>): Schema.FilterOutput {
  const all = Object.entries(collections);
  if (all.length > LIMITS.collections) return `at most ${LIMITS.collections}`;
  const problems: Schema.FilterIssue[] = [];
  const work = new Work(SCHEMA_WORK);
  for (const [key, { schema }] of all) {
    if (schema === undefined) continue;
    const found = schemaProblems(schema, work);
    if (Result.isFailure(found)) {
      const issue = "the schemas up to here are too much together. Use fewer or shorter patterns";
      problems.push({ path: [key, "schema"], issue });
      break;
    }
    for (const { path, message } of found.success)
      problems.push({ path: [key, "schema", ...path], issue: message });
  }
  return problems;
}

function sourcesOf({ sources, collections }: Pick<Manifest, "sources" | "collections">) {
  const problems: Schema.FilterIssue[] = Object.entries(sources)
    .filter(([, { into }]) => !Object.hasOwn(collections, into))
    .map(([key, { into }]) => ({
      path: ["sources", key, "into"],
      issue: `collection "${into}" is not declared in "collections"`,
    }));
  if (Object.keys(sources).length > LIMITS.sources)
    problems.unshift({ path: ["sources"], issue: `at most ${LIMITS.sources}` });
  return problems;
}

export const Manifest = Schema.Struct({
  $schema: Schema.optional(Schema.String),
  format: Schema.Literal(FORMAT_VERSION),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  description: max(1_000).pipe(withDefault("")),
  /** Served for paths that match no file. Use "index.html" for a single-page app. */
  fallback: Schema.optional(Schema.String),
  /** `parseManifest` fills it in: a default here would check all the schemas three times. */
  collections: record(name, Collection).check(Schema.makeFilter(schemasIn)),
  sources: record(name, Source).pipe(withDefault({})),
  /** Other hosts the page may load scripts, styles, images, fonts or data from. Each one needs
   * the owner's approval in the console before browsers are told to allow it. */
  hosts: Schema.Array(host).check(Schema.isMaxLength(20)).pipe(withDefault([])),
}).check(Schema.makeFilter(sourcesOf));
export type Manifest = typeof Manifest.Type;

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; problems: string[] };

/** Parse `site.json`. Problems read as instructions, because an agent will act on them. */
export function parseManifest(text: string): ManifestResult {
  if (text.length > LIMITS.manifestBytes)
    return { ok: false, problems: [`site.json can have at most ${LIMITS.manifestBytes} bytes.`] };
  const json = parseJson(text);
  if (Result.isFailure(json))
    return { ok: false, problems: [`site.json is not valid JSON: ${json.failure}`] };
  const site = isObject(json.success) ? { collections: {}, ...json.success } : json.success;
  const read = Schema.decodeUnknownResult(Manifest, reading)(site);
  if (Result.isSuccess(read)) return { ok: true, manifest: read.success };
  const issues = explain(read.failure);
  const problems = issues
    .slice(0, MAX_PROBLEMS)
    .map(
      ({ path, message }) =>
        `site.json ${path.length ? `at ${path.map(String).join(".").slice(0, 500)}` : ""}: ${message.slice(0, 1_000)}`,
    );
  // The last one can stand for all that nobody would read anyway.
  const found = issues.reduce((sum, { more = 1 }) => sum + more, 0);
  const more = found - problems.length;
  return { ok: false, problems: more ? [...problems, `And ${more} more problems.`] : problems };
}

const EMPTY = { description: "", hosts: [] };
const EMPTY_SOURCE = Result.getOrThrow(
  Schema.decodeUnknownResult(Source)({ url: "https://example.com", into: "x" }),
);

const mapValues = <T, U>(values: Record<string, T>, change: (value: T) => U): Record<string, U> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, change(value)]));

/**
 * A manifest that a host stored after `parseManifest`, perhaps years ago: it lacks the fields that
 * were added since, and gets their defaults. It is not checked again. That would cost too much for
 * every request, and a rule that became stricter must not take down a site that is live.
 */
export function readStoredManifest(text: string): Manifest {
  const stored = knownJson(text) as Manifest;
  return {
    ...EMPTY,
    ...stored,
    collections: mapValues(stored.collections ?? {}, (collection) => ({
      ...collection,
      access: { ...EDITORS, ...collection.access },
    })),
    sources: mapValues(stored.sources ?? {}, (source) => ({ ...EMPTY_SOURCE, ...source })),
  };
}

/** Enough to work on, and short enough to send. */
const MAX_PROBLEMS = 20;

/**
 * Plain sentences saying who can do what, one per collection. Shown before a site is published or
 * shared: "stops: anyone who can open the site can read; only editors can add, change and delete."
 */
export function describeAccess(manifest: Manifest): string[] {
  const who: Record<AccessLevel, string> = {
    anyone: "anyone who can open the site can",
    "signed-in": "anyone signed in who can open the site can",
    viewer: "people the site is shared with can",
    author: "whoever added an entry can",
    editor: "only editors can",
  };
  const verbs = { read: "read", create: "add", update: "change", delete: "delete" } as const;
  return Object.entries(manifest.collections).map(([key, { access }]) => {
    const allowed = new Map<AccessLevel, string[]>();
    for (const verb of ["read", "create", "update", "delete"] as const) {
      const level = verb === "create" && access.create === "author" ? "anyone" : access[verb];
      allowed.set(level, [...(allowed.get(level) ?? []), verbs[verb]]);
    }
    const parts = LEVELS.flatMap((level) => {
      const list = allowed.get(level);
      if (!list) return [];
      const last = list.pop() as string;
      return `${who[level]} ${list.length ? `${list.join(", ")} and ` : ""}${last}`;
    });
    return `${key}: ${parts.join("; ")}.`;
  });
}

/** Secret names a source refers to. */
export function secretsUsed(source: Source): string[] {
  const names = Object.values(source.headers).flatMap((value) =>
    [...value.matchAll(SECRET_REFERENCE)].map((match) => match[1] as string),
  );
  return [...new Set(names)];
}

/** Returns the reason a path cannot be a site file, or null when it is fine. */
export function pathProblem(path: string): string | null {
  if (!path || path.length > LIMITS.pathLength)
    return `must be 1 to ${LIMITS.pathLength} characters`;
  if (path.startsWith("/") || path.endsWith("/")) return "must not start or end with /";
  if (path.includes("\\") || path.includes("\0")) return "must not contain \\ or NUL";
  if (path.split("/").some((part) => part === "" || part === "." || part === ".."))
    return "must not contain empty, . or .. segments";
  if (path === "_sites" || path.startsWith("_sites/")) return "_sites/ is reserved for the host";
  return null;
}

export interface ArchivedDocument {
  id: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** Who wrote it, for the reader's information. Never used to grant access after an import. */
  origin: Origin;
  /** Some of it may have been written by a visitor or an outside service. Missing means true. */
  outside?: boolean | undefined;
  /**
   * Name of the source that stored it. After an import the document still belongs to that source,
   * which deletes it once it no longer returns it.
   */
  source?: string | undefined;
}

export interface ArchiveInfo {
  format: typeof FORMAT_VERSION;
  exportedAt: string;
  name: string;
  slug: string;
  version: number;
}

/** What kind of writer produced a document. */
export type Origin = "member" | "agent" | "visitor" | "source" | "import";
