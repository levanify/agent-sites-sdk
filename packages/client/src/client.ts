/** The library pages import from `/_sites/client.js`. It runs in browsers and has no dependencies. */

export type Scalar = string | number | boolean | null;
export type Condition =
  | Scalar
  | {
      eq?: Scalar | undefined;
      ne?: Scalar | undefined;
      gt?: Scalar | undefined;
      gte?: Scalar | undefined;
      lt?: Scalar | undefined;
      lte?: Scalar | undefined;
      in?: readonly Scalar[] | undefined;
    };

/** Fields are top-level fields of `data`, or `createdAt` / `updatedAt`. Conditions are ANDed. */
export interface Query {
  where?: Record<string, Condition> | undefined;
  /** Default `createdAt`. */
  orderBy?: string | undefined;
  direction?: "asc" | "desc" | undefined;
  /** Default 50, at most 200. */
  limit?: number | undefined;
  /** `nextCursor` of the page before. */
  cursor?: string | undefined;
}

export interface Document<T = Record<string, unknown>> {
  id: string;
  /** Goes up by one on every change. Pass it back as `rev` to avoid overwriting someone. */
  rev: number;
  data: T;
  createdAt: string;
  updatedAt: string;
  /** Who last wrote it. `label` is null unless the site is shared with the reader. */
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
  | { op: "create"; collection: string; id?: string | undefined; data: object }
  | { op: "update"; collection: string; id: string; data: object; rev?: number | undefined }
  | { op: "replace"; collection: string; id: string; data: object; rev?: number | undefined }
  | { op: "upsert"; collection: string; id: string; data: object }
  | { op: "delete"; collection: string; id: string; rev?: number | undefined };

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
   * Calls `onPage` now and after every change, while the tab is visible. Keeps trying after an
   * error, less and less often; `onError` hears about each one.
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

const POLL_MS = 4_000;
const SLOWEST_POLL_MS = 60_000;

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

/** Collection name -> what to run after this page has changed it. */
const watchers = new Map<string, Set<() => void>>();

/** All of the writes happen, in order, or none do. Deletes give null. */
export async function batch(writes: Write[]): Promise<(Document | null)[]> {
  const { documents } = await call<{ documents: (Document | null)[] }>("data", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes }),
  });
  for (const name of new Set(writes.map((write) => write.collection)))
    for (const refresh of watchers.get(name) ?? []) refresh();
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      let shown: number | undefined;
      let failures = 0;
      let checking = false;
      let checkAgain = false;
      let stopped = false;

      const check = async () => {
        clearTimeout(timer);
        if (stopped) return;
        if (checking) {
          checkAgain = true;
          return;
        }
        checking = true;
        let page: Page<T> | undefined;
        let problem: SiteDataError | undefined;
        try {
          // The number is read first: a change in between shows up as a new number next time.
          const { revision } = await call<{ revision: number }>(`${path}?revision`);
          if (revision !== shown) page = await list(query);
          shown = revision;
          failures = 0;
        } catch (error) {
          problem = error as SiteDataError;
          failures++;
        }
        checking = false;
        if (stopped) return;
        if (checkAgain) {
          checkAgain = false;
          void check();
        } else if (!document.hidden)
          timer = setTimeout(check, Math.min(POLL_MS * 2 ** failures, SLOWEST_POLL_MS));
        // Last, so that an error thrown by the page's own code does not end the watch.
        if (page) onPage(page);
        if (problem) onError(problem);
      };
      const onVisibility = () => (document.hidden ? clearTimeout(timer) : check());

      const others = watchers.get(name) ?? new Set();
      watchers.set(name, others.add(check));
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", check);
      void check();
      return {
        stop() {
          stopped = true;
          clearTimeout(timer);
          others.delete(check);
          document.removeEventListener("visibilitychange", onVisibility);
          window.removeEventListener("focus", check);
        },
      };
    },
  };
}
