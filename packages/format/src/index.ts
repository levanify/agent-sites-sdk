/**
 * The Agent Sites format, version 1.
 *
 * A site is a folder of static files with a `site.json` at its root. `site.json` declares what the
 * host must provide: collections of JSON documents, who may touch them, and data the host fetches
 * on a schedule. Nothing here names a cloud or an agent. That is what makes a site portable.
 */
import { z } from "zod";
import { type DocumentSchema, schemaProblems } from "./schema.ts";
import { TooMuchWork, Work } from "./work.ts";

export {
  ARCHIVE,
  type ArchiveLayout,
  type ArchivePlace,
  archiveLayout,
  dataPath,
  isArchiveJunk,
  MANIFEST_PATH,
} from "./archive.ts";
export { type DocumentSchema, schemaValidator } from "./schema.ts";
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
  importDataBytes: 250 * 1024 * 1024,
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
  webhooks: 10,
  /** Shortest time between two scheduled refreshes of one source. */
  sourceMinIntervalMinutes: 5,
} as const;

/**
 * Who may do something to a collection. A small closed set, so an agent cannot write a rule that is
 * subtly wrong. Ordered from most to least open. Editors and owners always pass every rule.
 *
 * - `anyone`: whoever can open the site, signed in or not
 * - `signed-in`: whoever can open the site and is signed in
 * - `viewer`: people added to the site by name, in any role
 * - `author`: the person who created that document (for `create`, same as `anyone`)
 * - `editor`: editors and owners
 */
export const AccessLevel = z.enum(["anyone", "signed-in", "viewer", "author", "editor"]);
export type AccessLevel = z.infer<typeof AccessLevel>;

const name = z
  .string()
  .regex(
    /^[a-z][a-z0-9_-]{0,62}$/,
    "use lowercase letters, digits, - and _, starting with a letter",
  );

/** `localhost`, IP addresses and ports are refused here; the fetcher checks again at run time. */
const host = z
  .string()
  .regex(
    /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    'use a bare public host name such as "tile.openstreetmap.org"',
  );

export const Access = z
  .strictObject({
    read: AccessLevel.default("editor"),
    create: AccessLevel.default("editor"),
    update: AccessLevel.default("editor"),
    delete: AccessLevel.default("editor"),
  })
  .describe("Anything left out is open to editors only.");
export type Access = z.infer<typeof Access>;

const Collection = z.strictObject({
  description: z.string().max(500).optional(),
  /** What every document must look like, in the part of JSON Schema that `schema.ts` lists. */
  schema: z.custom<DocumentSchema>().optional(),
  access: Access.default({ read: "editor", create: "editor", update: "editor", delete: "editor" }),
});
export type Collection = z.infer<typeof Collection>;

/** Steps of checking all schemas of one site.json, about 0.2 s. A write has more, see core. */
const SCHEMA_WORK = 20_000_000;

const Collections = z.record(name, Collection).superRefine((collections, ctx) => {
  const report = (message: string, ...path: (string | number)[]) =>
    ctx.addIssue({ code: "custom", path, message });
  const all = Object.entries(collections);
  if (all.length > LIMITS.collections) return report(`at most ${LIMITS.collections}`);
  const work = new Work(SCHEMA_WORK);
  for (const [key, { schema }] of all) {
    if (schema === undefined) continue;
    try {
      for (const { path, message } of schemaProblems(schema, work))
        report(message, key, "schema", ...path);
    } catch (error) {
      if (!(error instanceof TooMuchWork)) throw error;
      return report(
        "the schemas up to here are too much together. Use fewer or shorter patterns",
        key,
        "schema",
      );
    }
  }
});

/** `{{secret:NAME}}` in a header value is filled in by the host and never reaches the site. */
export const SECRET_REFERENCE = /\{\{secret:([A-Z][A-Z0-9_]{0,62})\}\}/g;

const RequestHeaders = z
  .record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().max(2_000))
  .refine((headers) => Object.keys(headers).length <= LIMITS.headersPerSource, {
    error: `at most ${LIMITS.headersPerSource} headers are sent. Remove some`,
  })
  .default({});

export const Source = z
  .strictObject({
    description: z.string().max(500).optional(),
    url: z.url({ protocol: /^https$/, error: "use an https:// URL" }).max(2_000),
    headers: RequestHeaders,
    /** Five-field cron. Leave out to refresh only on request. */
    schedule: z.string().max(100).optional(),
    timezone: z.string().max(64).default("UTC"),
    /** Collection that receives the result. Must be declared in `collections`. */
    into: name,
    /**
     * `snapshot` stores the whole JSON response as one document with id `latest`.
     * `rows` stores each element of the array at `items` as its own document.
     */
    mode: z.enum(["snapshot", "rows"]).default("snapshot"),
    /** Dot path to the array, for example `data.results`. Empty means the response is the array. */
    items: z.string().max(200).default(""),
    /** Dot path inside one element that gives the document id. Required for `rows`. */
    key: z.string().max(200).optional(),
    /** New field name -> dot path inside one element. Left out, the element is stored as it is. */
    fields: z
      .record(name.or(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/)), z.string().max(200))
      .optional(),
    /** With `rows`: delete documents that this refresh did not return. */
    prune: z.boolean().default(true),
  })
  .refine((s) => s.mode !== "rows" || s.key, {
    path: ["key"],
    message: 'mode "rows" needs "key", the path of the value that identifies each row',
  });
export type Source = z.infer<typeof Source>;

export const ChangeKind = z.enum(["create", "update", "delete"]);
export type ChangeKind = z.infer<typeof ChangeKind>;

/** The one host a webhook sends to. Empty when the address does not say it plainly. */
export const hostOf = ({ url }: { url: string }): string =>
  /^https:\/\/([^/?#{}:@\\\s]+)(?=[/?#]|$)/.exec(url)?.[1] ?? "";

/** Tells another service about changes that people and agents make in one collection. */
export const Webhook = z.strictObject({
  description: z.string().max(500).optional(),
  /** May contain `{{secret:NAME}}` after the host, because many services put a key in the address. */
  url: z
    .string()
    .max(2_000)
    .refine((url) => host.safeParse(hostOf({ url })).success, {
      error: "use an https:// URL with a public host name and no port or password",
    }),
  headers: RequestHeaders,
  collection: name,
  on: z.array(ChangeKind).min(1).default(["create"]),
});
export type Webhook = z.infer<typeof Webhook>;

export const Manifest = z
  .strictObject({
    $schema: z.string().optional(),
    format: z.literal(FORMAT_VERSION),
    name: z.string().min(1).max(100),
    description: z.string().max(1_000).default(""),
    /** Served for paths that match no file. Use "index.html" for a single-page app. */
    fallback: z.string().optional(),
    collections: Collections.default({}),
    sources: z.record(name, Source).default({}),
    webhooks: z.record(name, Webhook).default({}),
    /** Other hosts the page may load scripts, styles, images, fonts or data from. Each one needs
     * the owner's approval in the console before browsers are told to allow it. */
    hosts: z.array(host).max(20).default([]),
  })
  .superRefine((m, ctx) => {
    if (Object.keys(m.sources).length > LIMITS.sources)
      ctx.addIssue({ code: "custom", path: ["sources"], message: `at most ${LIMITS.sources}` });
    for (const [key, source] of Object.entries(m.sources))
      if (!Object.hasOwn(m.collections, source.into))
        ctx.addIssue({
          code: "custom",
          path: ["sources", key, "into"],
          message: `collection "${source.into}" is not declared in "collections"`,
        });
    if (Object.keys(m.webhooks).length > LIMITS.webhooks)
      ctx.addIssue({ code: "custom", path: ["webhooks"], message: `at most ${LIMITS.webhooks}` });
    for (const [key, { collection }] of Object.entries(m.webhooks))
      if (!Object.hasOwn(m.collections, collection))
        ctx.addIssue({
          code: "custom",
          path: ["webhooks", key, "collection"],
          message: `collection "${collection}" is not declared in "collections"`,
        });
  });
export type Manifest = z.infer<typeof Manifest>;

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; problems: string[] };

/** Parse `site.json`. Problems read as instructions, because an agent will act on them. */
export function parseManifest(text: string): ManifestResult {
  if (text.length > LIMITS.manifestBytes)
    return { ok: false, problems: [`site.json can have at most ${LIMITS.manifestBytes} bytes.`] };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, problems: [`site.json is not valid JSON: ${(error as Error).message}`] };
  }
  const result = Manifest.safeParse(json);
  if (result.success) return { ok: true, manifest: result.data };
  const { issues } = result.error;
  const problems = issues
    .slice(0, MAX_PROBLEMS)
    .map(
      ({ path, message }) =>
        `site.json ${path.length ? `at ${path.join(".").slice(0, 500)}` : ""}: ${message.slice(0, 1_000)}`,
    );
  const more = issues.length - problems.length;
  return { ok: false, problems: more ? [...problems, `And ${more} more problems.`] : problems };
}

const EMPTY = Manifest.parse({ format: FORMAT_VERSION, name: "x" });
const EMPTY_COLLECTION = Collection.parse({});
const EMPTY_SOURCE = Source.parse({ url: "https://example.com", into: "x" });

const mapValues = <T, U>(values: Record<string, T>, change: (value: T) => U): Record<string, U> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, change(value)]));

/**
 * A manifest that a host stored after `parseManifest`, perhaps years ago: it lacks the fields that
 * were added since, and gets their defaults. It is not checked again. That would cost too much for
 * every request, and a rule that became stricter must not take down a site that is live.
 */
export function readStoredManifest(text: string): Manifest {
  const stored = JSON.parse(text) as Manifest;
  return {
    ...EMPTY,
    ...stored,
    collections: mapValues(stored.collections ?? {}, (collection) => ({
      ...collection,
      access: { ...EMPTY_COLLECTION.access, ...collection.access },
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
    viewer: "people added to the site can",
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
    const parts = AccessLevel.options.flatMap((level) => {
      const list = allowed.get(level);
      if (!list) return [];
      const last = list.pop() as string;
      return `${who[level]} ${list.length ? `${list.join(", ")} and ` : ""}${last}`;
    });
    return `${key}: ${parts.join("; ")}.`;
  });
}

const secretsIn = (texts: string[]): string[] => [
  ...new Set(
    texts.flatMap((text) =>
      [...text.matchAll(SECRET_REFERENCE)].map((match) => match[1] as string),
    ),
  ),
];

/** Every secret a manifest refers to, with the one host that each is for. */
export const secretsNeeded = ({
  sources,
  webhooks,
}: Manifest): { name: string; host: string }[] => [
  ...Object.values(sources).flatMap(({ url, headers }) =>
    secretsIn(Object.values(headers)).map((name) => ({ name, host: new URL(url).hostname })),
  ),
  ...Object.values(webhooks).flatMap((webhook) =>
    secretsIn([webhook.url, ...Object.values(webhook.headers)]).map((name) => ({
      name,
      host: hostOf(webhook),
    })),
  ),
];

/** Every outside host that a person has to approve: the page's, and those that webhooks send to. */
export const hostsNeeded = ({ hosts, webhooks }: Manifest): string[] => [
  ...new Set([...hosts, ...Object.values(webhooks).map(hostOf)]),
];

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
  outside?: boolean;
  /**
   * Name of the source that stored it. After an import the document still belongs to that source,
   * which deletes it once it no longer returns it.
   */
  source?: string;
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
