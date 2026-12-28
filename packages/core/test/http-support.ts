/** The real HTTP layer over small fake services, for http*.test.ts and the client library's tests. */
import { Manifest } from "@agent-sites/format";
import { attribute } from "../src/actors.ts";
import type {
  AuthService,
  DataContext,
  DataService,
  Document,
  Role,
  Services,
  Site,
  SitesService,
  SnapshotsService,
  SourcesService,
  TransferService,
  UncheckedSites,
  UserActor,
  Version,
  WebhooksService,
  Write,
} from "../src/contracts.ts";
import { Changes } from "../src/data/changes.ts";
import { limitStrangers } from "../src/data/limits.ts";
import { SiteError } from "../src/errors.ts";
import { createApp } from "../src/http/index.ts";
import type { Config } from "../src/ports.ts";
import { fake, testConfig, testPorts } from "./support.ts";

export const person = (userId: string): UserActor => ({
  kind: "user",
  userId,
  name: userId[0]?.toUpperCase() + userId.slice(1),
  email: `${userId}@example.com`,
  guest: userId.startsWith("guest"),
});

export const httpsConfig: Config = {
  ...testConfig,
  appOrigin: "https://app.example.com",
  sitesHost: "example-sites.com",
};

export async function testApp(config: Config = httpsConfig) {
  const ports = await testPorts();
  const sites = new Map<string, Site>();
  const members = new Map<string, Role>();
  const versions = new Map<string, Version>();
  const contents = new Map<string, Uint8Array>();
  const approved = new Set<string>();
  const recorded: unknown[][] = [];
  const codes = new Map<string, string>();
  const sessions = new Map<string, string>();
  const documents = new Map<string, Document & { authorId: string }>();
  const contexts: DataContext[] = [];
  let revision = 0;
  const waiters = new Changes();
  let tokens = 0;
  let made = 0;

  const found = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error("The test did not add it.");
    return value;
  };
  const actorId = (ctx: DataContext) => attribute(ctx.actor, ctx.membership).id;
  const services: Services = {
    accounts: null,
    auth: fake<AuthService>({
      handle: async () => null,
      currentUser: async (request: Request) => {
        const id = /console=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1];
        return id ? person(id) : null;
      },
      currentAgent: async () => null,
      challenge: async () =>
        new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } }),
      createSiteCode: async (userId: string, siteId: string) => {
        const code = `code${++tokens}`;
        codes.set(code, `${siteId} ${userId}`);
        return code;
      },
      redeemSiteCode: async (siteId: string, code: string) => {
        const [boundTo, userId] = codes.get(code)?.split(" ") ?? [];
        codes.delete(code);
        if (boundTo !== siteId || !userId) return null;
        const token = `session${++tokens}`;
        sessions.set(token, `${siteId} ${userId}`);
        return { token, user: person(userId) };
      },
      siteUser: async (siteId: string, token: string) => {
        const [boundTo, userId] = sessions.get(token)?.split(" ") ?? [];
        return boundTo === siteId && userId ? person(userId) : null;
      },
      endSiteSession: async (_: string, token: string) => void sessions.delete(token),
    }),
    sites: fake<SitesService>({
      unchecked: fake<UncheckedSites>({
        find: async (key: string) =>
          [...sites.values()].find((site) => site.id === key || site.slug === key) ?? null,
        membership: async (siteId: string, { userId }: UserActor) =>
          members.get(`${siteId} ${userId}`) ?? null,
        version: async (siteId, number) => found(versions.get(`${siteId} ${number}`)),
        readFile: async (_, entry) => found(contents.get(entry.hash)),
        approvedHosts: async () => [...approved],
        record: async (...entry: unknown[]) => void recorded.push(entry),
      }),
    }),
    data: fake<DataService>({
      get: async (ctx: DataContext, collection: string, id: string) => {
        const found = documents.get(`${collection}/${id}`);
        if (!found) throw new SiteError("not_found", "There is no such document.");
        return { ...found, mine: found.authorId === actorId(ctx) };
      },
      query: async (ctx: DataContext, collection: string) => {
        contexts.push(ctx);
        if (!ctx.manifest.collections[collection])
          throw new SiteError("not_found", `There is no collection "${collection}".`);
        const found = [...documents]
          .filter(([key]) => key.startsWith(`${collection}/`))
          .map(([, doc]) => ({ ...doc, mine: doc.authorId === actorId(ctx) }));
        return { documents: found, nextCursor: null, total: found.length };
      },
      write: async (ctx: DataContext, writes: Write[]) => {
        contexts.push(ctx);
        await limitStrangers(ports, ctx, writes.length);
        revision++;
        waiters.tell("");
        return writes.map((write) => {
          const key = `${write.collection}/${write.id ?? `d${++made}`}`;
          const before = documents.get(key);
          if (write.op === "create" && before)
            throw new SiteError("conflict", "It exists already.");
          if ("rev" in write && write.rev && write.rev !== before?.rev)
            throw new SiteError("conflict", "Someone changed it first.", {
              currentRev: before?.rev,
            });
          if (write.op === "delete") {
            documents.delete(key);
            return null;
          }
          const at = ports.now().toISOString();
          const { authorId, ...document } = {
            id: key.slice(write.collection.length + 1),
            rev: (before?.rev ?? 0) + 1,
            data: { ...(write.op === "update" && before?.data), ...write.data },
            createdAt: before?.createdAt ?? at,
            updatedAt: at,
            by: attribute(ctx.actor, ctx.membership),
            outside: ctx.membership === null,
            authorId: before?.authorId ?? actorId(ctx),
            mine: true,
          };
          documents.set(key, { ...document, authorId });
          return document;
        });
      },
      revision: async () => revision,
      changes: async (_, known) => {
        const now = () => Object.fromEntries(Object.keys(known).map((name) => [name, revision]));
        if (Object.values(known).every((known) => known === revision))
          await waiters.next("", 25_000);
        return now();
      },
    }),
    sources: fake<SourcesService>({}),
    snapshots: fake<SnapshotsService>({}),
    webhooks: fake<WebhooksService>({}),
    transfer: fake<TransferService>({
      receiveUpload: async (token: string, readBody: () => Promise<Uint8Array>) => {
        if (token !== "up_1") throw new SiteError("not_found", "This link has expired.");
        const size = (await readBody()).length;
        const by = { origin: "member", id: "user:ann", label: "Ann" } as const;
        const manifest = Manifest.parse({ format: 1, name: "Trip" });
        const files = { "index.html": { hash: "h", size } };
        return { number: 3, message: "", by, createdAt: "", files, manifest };
      },
      importSite: async (_, body, input) => ({
        ...{ id: "site_new", slug: "new", name: input.name ?? `${body.length} bytes` },
        ...{
          ownerId: "ann",
          organizationId: null,
          role: "owner",
          membership: "owner",
          visibility: "private",
        },
        ...{ draftVersion: 1, liveVersion: null, createdAt: "", updatedAt: "", lastChange: null },
        ...{ url: "", draftUrl: "" },
      }),
    }),
  };

  const app = createApp({ ports, config, access: null, services });
  const { protocol } = new URL(config.appOrigin);

  return {
    ...{ config, ports, services, app, sites, members, approved, recorded, sessions, contexts },
    origin: (host: string) => `${protocol}//${host}.${config.sitesHost}`,
    /** Version 1 is live and version 2 the draft, both with these files. */
    addSite(
      slug: string,
      options: Partial<Site> = {},
      files: Record<string, string> = {},
      manifest = {},
    ) {
      const site: Site = {
        ...{
          id: `site_${slug}`,
          slug,
          name: `The ${slug} site`,
          ownerId: "owner",
          organizationId: null,
        },
        ...{ visibility: "public", draftVersion: 2, liveVersion: 1, createdAt: "", updatedAt: "" },
        ...options,
      };
      sites.set(site.id, site);
      const tree: Version["files"] = {};
      for (const [path, text] of Object.entries({
        "site.json": "{}",
        "index.html": "<h1>Home</h1>",
        ...files,
      })) {
        const bytes = new TextEncoder().encode(text);
        tree[path] = { hash: `hash-of-${slug}-${path}`, size: bytes.length };
        contents.set(`hash-of-${slug}-${path}`, bytes);
      }
      for (const number of [1, 2])
        versions.set(`${site.id} ${number}`, {
          ...{ number, message: "", by: attribute(person("owner"), "owner"), createdAt: "" },
          files: tree,
          manifest: Manifest.parse({
            ...{ format: 1, name: number === 1 ? "live" : "draft", collections: { stops: {} } },
            ...manifest,
          }),
        });
      return site;
    },
    addMember: (site: Site, userId: string, role: Role) =>
      members.set(`${site.id} ${userId}`, role),
  };
}

export type TestApp = Awaited<ReturnType<typeof testApp>>;

/** Keeps cookies per host and follows redirects, as far as a browser would. */
export class Browser {
  readonly cookies = new Map<string, Map<string, string>>();
  readonly visited: string[] = [];
  readonly test: Pick<TestApp, "app" | "config">;
  readonly address: string | undefined;
  /** `address` is what the target would put in x-forwarded-for. */
  constructor(test: Pick<TestApp, "app" | "config">, address?: string) {
    this.test = test;
    this.address = address;
  }

  async once(url: string, init: RequestInit = {}): Promise<Response> {
    const { host } = new URL(url);
    const jar = this.cookies.get(host) ?? new Map<string, string>();
    this.cookies.set(host, jar);
    const headers = new Headers(init.headers);
    if (this.address) headers.set("x-forwarded-for", this.address);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await this.test.app.fetch(new Request(url, { ...init, headers }));
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      if (/Max-Age=0/.test(cookie)) jar.delete(name as string);
      else jar.set(name as string, value as string);
    }
    this.visited.push(url);
    return response;
  }

  async open(url: string, init: RequestInit = {}): Promise<Response> {
    let response = await this.once(url, init);
    for (let hops = 0; response.status === 303; hops++) {
      if (hops > 8) throw new Error(`Too many redirects: ${this.visited.slice(-4).join(" -> ")}`);
      const to = new URL(response.headers.get("location") as string, this.visited.at(-1));
      response = await this.once(to.href);
    }
    return response;
  }

  signInToConsole(userId: string) {
    this.cookies.set(new URL(this.test.config.appOrigin).host, new Map([["console", userId]]));
  }
}
