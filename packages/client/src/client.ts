/** The library pages import from `/_sites/client.js`. It runs in browsers and has no dependencies. */

export type Scalar = string | number | boolean | null;
export type Condition =
  | Scalar
  | {
      eq?: Scalar;
      ne?: Scalar;
      gt?: Scalar;
      gte?: Scalar;
      lt?: Scalar;
      lte?: Scalar;
      in?: Scalar[];
    };

/** Fields are top-level fields of `data`, or `createdAt` / `updatedAt`. Conditions are ANDed. */
export interface Query {
  where?: Record<string, Condition>;
  /** Default `createdAt`. */
  orderBy?: string;
  direction?: "asc" | "desc";
  /** Default 50, at most 200. */
  limit?: number;
  /** `nextCursor` of the page before. */
  cursor?: string;
}

export interface Document<T = Record<string, unknown>> {
  id: string;
  /** Goes up by one on every change. Pass it back as `rev` to avoid overwriting someone. */
  rev: number;
  data: T;
  createdAt: string;
  updatedAt: string;
  /** Who last wrote it. `label` is null unless the reader was added to the site. */
  by: { origin: "member" | "agent" | "visitor" | "source" | "import"; label: string | null };
  /** True when the reader created it. */
  mine: boolean;
}

export interface Page<T = Record<string, unknown>> {
  documents: Document<T>[];
  nextCursor: string | null;
  total: number;
}

export type Write =
  | { op: "create"; collection: string; id?: string; data: object }
  | { op: "update"; collection: string; id: string; data: object; rev?: number }
  | { op: "replace"; collection: string; id: string; data: object; rev?: number }
  | { op: "upsert"; collection: string; id: string; data: object }
  | { op: "delete"; collection: string; id: string; rev?: number };

export interface Me {
  signedIn: boolean;
  name: string | null;
  role: "owner" | "editor" | "viewer" | null;
}

export interface Watch {
  stop(): void;
}

export interface Collection<T> {
  get(id: string): Promise<Document<T>>;
  list(query?: Query): Promise<Page<T>>;
  /** Pass an `id` of your own to make a retry safe: a second create with it is a conflict. */
  create(data: T, options?: { id?: string }): Promise<Document<T>>;
  /** Changes only the fields given. */
  update(id: string, data: Partial<T>, options?: { rev?: number }): Promise<Document<T>>;
  /** Replaces the whole document. */
  replace(id: string, data: T, options?: { rev?: number }): Promise<Document<T>>;
  /** Creates it, or replaces the whole document that is there. */
  upsert(id: string, data: T): Promise<Document<T>>;
  remove(id: string, options?: { rev?: number }): Promise<void>;
  /**
   * Calls `onPage` now and as soon as anybody changes the collection, while the tab is visible.
   * Keeps trying after an error, less and less often; `onError` hears about each one.
   */
  watch(
    query: Query,
    onPage: (page: Page<T>) => void,
    onError?: (error: SiteDataError) => void,
  ): Watch;
}

/** `code` is one of: invalid, unauthorized, forbidden, not_found, conflict, limit, too_many, internal, offline. */
export class SiteDataError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SiteDataError";
    this.code = code;
  }
}

/** At least this long between two looks at a collection that others keep changing. */
const PAUSE_MS = 1_000;
const RETRY_MS = 4_000;
const SLOWEST_RETRY_MS = 60_000;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/_sites/${path}`, init);
  } catch {
    throw new SiteDataError("offline", "Could not reach the server.");
  }
  const body = await response.json().catch(() => null);
  if (response.ok && body) return body as T;
  const { error } = (body ?? {}) as { error?: { code?: string; message?: string } };
  throw new SiteDataError(
    error?.code ?? "internal",
    error?.message ?? `The server answered ${response.status}.`,
  );
}

interface Watcher {
  refresh(): void;
  fail(error: SiteDataError): void;
}
/** By collection. */
const watchers = new Map<string, Set<Watcher>>();
/** The last revision heard of each watched collection. None yet for one that is to be shown anew. */
const known = new Map<string, number | null>();
let asking: AbortController | undefined;
let nextAsk: ReturnType<typeof setTimeout> | undefined;
let failures = 0;

const retryAfter = (failed: number) => Math.min(RETRY_MS * 2 ** failed, SLOWEST_RETRY_MS);

function askSoon(ms = 0) {
  asking?.abort();
  asking = undefined;
  clearTimeout(nextAsk);
  nextAsk = setTimeout(ask, ms);
}

/**
 * The server answers once a collection differs from what we know, or after a while. One request for
 * the whole page, because browsers allow only a few at a time.
 */
async function ask() {
  if (!watchers.size || document.hidden) return;
  const request = new AbortController();
  asking = request;
  const since = Object.fromEntries(
    [...watchers.keys()].map((name) => [name, known.get(name) ?? -1]),
  );
  let pause = PAUSE_MS;
  let tell: () => void = () => {};
  try {
    const { revisions } = await call<{ revisions: Record<string, number | null> }>(
      `data?since=${encodeURIComponent(JSON.stringify(since))}`,
      { signal: request.signal },
    );
    if (asking !== request) return;
    failures = 0;
    const changed = Object.entries(revisions).filter(
      ([name, revision]) => !known.has(name) || known.get(name) !== revision,
    );
    for (const [name, revision] of changed) known.set(name, revision);
    tell = () => {
      for (const [name] of changed)
        for (const watcher of watchers.get(name) ?? []) watcher.refresh();
    };
  } catch (error) {
    if (asking !== request) return;
    pause = retryAfter(++failures);
    tell = () => {
      for (const each of watchers.values())
        for (const watcher of each) watcher.fail(error as SiteDataError);
    };
  }
  askSoon(pause);
  tell();
}

let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  document.addEventListener("visibilitychange", () => askSoon());
  window.addEventListener("focus", () => askSoon());
}

/** All of the writes happen, in order, or none do. Deletes give null. */
export async function batch(writes: Write[]): Promise<(Document | null)[]> {
  const { documents } = await call<{ documents: (Document | null)[] }>("data", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes }),
  });
  if (writes.some((write) => watchers.has(write.collection))) askSoon();
  return documents;
}

let whoami: Promise<Me> | undefined;

/** Who is looking at the page. Asked once per page load. */
export function me(): Promise<Me> {
  whoami ??= call<Me>("me").catch((error) => {
    whoami = undefined;
    throw error;
  });
  return whoami;
}

export function collection<T extends object = Record<string, unknown>>(
  name: string,
): Collection<T> {
  const path = `data/${encodeURIComponent(name)}`;
  const list = (query: Query = {}): Promise<Page<T>> =>
    call(`${path}?q=${encodeURIComponent(JSON.stringify(query))}`);
  const write = async (change: Write) => (await batch([change]))[0] as Document<T>;

  return {
    get: (id) => call(`${path}/${encodeURIComponent(id)}`),
    list,
    create: (data, { id } = {}) => write({ op: "create", collection: name, id, data }),
    update: (id, data, { rev } = {}) => write({ op: "update", collection: name, id, data, rev }),
    replace: (id, data, { rev } = {}) => write({ op: "replace", collection: name, id, data, rev }),
    upsert: (id, data) => write({ op: "upsert", collection: name, id, data }),
    remove: async (id, { rev } = {}) => {
      await write({ op: "delete", collection: name, id, rev });
    },
    watch(query, onPage, onError = (error) => console.warn(error)) {
      let retry: ReturnType<typeof setTimeout> | undefined;
      let failed = 0;
      let busy = false;
      let again = false;
      let stopped = false;

      const refresh = async () => {
        clearTimeout(retry);
        if (busy) {
          again = true;
          return;
        }
        busy = true;
        again = false;
        let page: Page<T> | undefined;
        let problem: SiteDataError | undefined;
        try {
          page = await list(query);
          failed = 0;
        } catch (error) {
          problem = error as SiteDataError;
        }
        busy = false;
        if (stopped) return;
        if (again) void refresh();
        else if (problem) retry = setTimeout(refresh, retryAfter(++failed));
        // Last, so that an error thrown by the page's own code does not end the watch.
        if (page) onPage(page);
        if (problem) onError(problem);
      };
      const watcher: Watcher = { refresh, fail: (error) => onError(error) };

      const others = watchers.get(name) ?? new Set();
      watchers.set(name, others.add(watcher));
      known.delete(name);
      listen();
      askSoon();
      return {
        stop() {
          stopped = true;
          clearTimeout(retry);
          others.delete(watcher);
          if (others.size || watchers.get(name) !== others) return;
          watchers.delete(name);
          known.delete(name);
          askSoon();
        },
      };
    },
  };
}
