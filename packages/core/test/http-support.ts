/**
 * The real HTTP layer, sessions and people over small fake services, for http*.test.ts and the client
 * library's tests.
 */
import type { Principal, Share } from "@agent-access/client";
import { pretendPeople } from "@agent-access/client/testing";
import { manifestOf } from "../../format/test/support.ts";
import { attribute } from "../src/actors.ts";
import {
  type DataContext,
  type Document,
  type Role,
  SCOPES,
  type Site,
  type Version,
  type Visibility,
  type Write,
} from "../src/contracts.ts";
import { sql } from "../src/db/sql.ts";
import { refuse } from "../src/errors.ts";
import {
  all,
  type Config,
  type Context,
  createAccess,
  createActivity,
  createApp,
  createSessions,
  type DataService,
  limitStrangers,
  type Services,
  type SitesService,
  type SourcesService,
  type TransferService,
  type UncheckedSites,
} from "./promises.ts";
import { fake, testConfig, testPorts } from "./support.ts";

export const httpsConfig: Config = {
  ...testConfig,
  appOrigin: "https://app.example.com",
  sitesHost: "example-sites.com",
};

export async function testApp(config: Config = httpsConfig) {
  const ports = await testPorts();
  const sites = new Map<string, Site>();
  const people = pretendPeople({
    origin: config.appOrigin,
    resource: `${config.appOrigin}/mcp`,
    scopes: SCOPES,
  });
  const acme = people.organization("Acme");
  const known = new Map<string, ReturnType<typeof people.person>>();
  /** Somebody at Acme, made when first named. */
  const personOf = (name: string) => {
    const person =
      known.get(name) ?? people.person((name[0] as string).toUpperCase() + name.slice(1), acme);
    known.set(name, person);
    return person;
  };
  const versions = new Map<string, Version>();
  const contents = new Map<string, Uint8Array>();
  const approved = new Set<string>();
  const documents = new Map<string, Document & { authorId: string }>();
  const contexts: DataContext[] = [];
  let revision = 0;
  let made = 0;

  const found = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error("The test did not add it.");
    return value;
  };
  const actorId = (ctx: DataContext) => attribute(ctx.actor, ctx.membership).id;
  const services = {
    sites: fake<SitesService>({
      unchecked: fake<UncheckedSites>({
        find: async (key: string) =>
          [...sites.values()].find((site) => site.id === key || site.slug === key) ?? null,
        version: async (siteId, number) => found(versions.get(`${siteId} ${number}`)),
        readFile: async (_, entry) => found(contents.get(entry.hash)),
        approvedHosts: async () => [...approved],
        opening: async (site, draft, user) => access.opening(site, draft, user),
        isPublic: async (site) => access.isPublic(site),
        report: async (...said) => createActivity(context).report(...said),
      }),
    }),
    data: fake<DataService>({
      get: async (ctx: DataContext, collection: string, id: string) => {
        const found = documents.get(`${collection}/${id}`);
        if (!found) throw refuse("not_found", "There is no such document.");
        return { ...found, mine: found.authorId === actorId(ctx) };
      },
      query: async (ctx: DataContext, collection: string) => {
        contexts.push(ctx);
        if (!ctx.manifest.collections[collection])
          throw refuse("not_found", `There is no collection "${collection}".`);
        const found = [...documents]
          .filter(([key]) => key.startsWith(`${collection}/`))
          .map(([, doc]) => ({ ...doc, mine: doc.authorId === actorId(ctx) }));
        return { documents: found, nextCursor: null, total: found.length };
      },
      write: async (ctx: DataContext, writes: readonly Write[]) => {
        contexts.push(ctx);
        await limitStrangers(ports, ctx, writes.length);
        revision++;
        return writes.map((write) => {
          const key = `${write.collection}/${write.id ?? `d${++made}`}`;
          const before = documents.get(key);
          if (write.op === "create" && before) throw refuse("conflict", "It exists already.");
          if ("rev" in write && write.rev && write.rev !== before?.rev)
            throw refuse("conflict", "Someone changed it first.", {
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
    }),
    sources: fake<SourcesService>({}),
    transfer: fake<TransferService>({
      receiveUpload: async (token: string, readBody: () => Promise<Uint8Array>) => {
        if (token !== "up_1") throw refuse("not_found", "This link has expired.");
        const size = (await readBody()).length;
        const by = { origin: "member", id: "user:ann", label: "Ann" } as const;
        const manifest = manifestOf({ format: 1, name: "Trip" });
        const files = { "index.html": { hash: "h", size } };
        return { number: 3, message: "", by, createdAt: "", files, manifest };
      },
      importSite: async (_, body, input) => ({
        ...{ id: "site_new", slug: "new", name: input.name ?? `${body.length} bytes` },
        ...{ organization: acme, shares: [], role: "owner", visibility: "private" },
        ...{ draftVersion: 1, liveVersion: null, createdAt: "", updatedAt: "", lastChange: null },
        ...{ url: "", draftUrl: "" },
      }),
    }),
  } as Services;

  const context: Context = { ports, config, people, services };
  const access = createAccess(context);
  services.sessions = createSessions(context);
  const app = createApp(context);
  const { protocol } = new URL(config.appOrigin);

  return {
    ...{ config, ports, people, acme, personOf, app, sites, approved, contexts },
    services: context.services,
    reported: async () => {
      const rows = await all<{ detail: string }>(
        ports.control,
        sql`SELECT detail FROM activity WHERE action = 'reported' ORDER BY at, id`,
      );
      return rows.map(({ detail }) => JSON.parse(detail) as unknown);
    },
    origin: (host: string) => `${protocol}//${host}.${config.sitesHost}`,
    /** What a console session of theirs looks like to a browser. */
    cookieOf: (name: string) => personOf(name).cookie,
    /** Public unless said otherwise. Version 1 is live and version 2 the draft, both with these files. */
    addSite(
      slug: string,
      { visibility = "public", ...options }: Partial<Site> & { visibility?: Visibility } = {},
      files: Record<string, string> = {},
      manifest = {},
    ) {
      const shares: Share[] = [{ principal: personOf("owner").in(acme), role: "owner" }];
      if (visibility === "public") shares.push({ principal: "everyone", role: "viewer" });
      if (visibility === "organization")
        shares.push({ principal: `organization:${acme}`, role: "viewer" });
      const site: Site = {
        ...{ id: `site_${slug}`, slug, name: `The ${slug} site`, organization: acme, shares },
        ...{ draftVersion: 2, liveVersion: 1, createdAt: "", updatedAt: "" },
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
          ...{
            number,
            message: "",
            by: { origin: "member" as const, id: "user:owner", label: "Owner" },
            createdAt: "",
          },
          files: tree,
          manifest: manifestOf({
            ...{ format: 1, name: number === 1 ? "live" : "draft", collections: { stops: {} } },
            ...manifest,
          }),
        });
      return site;
    },
    addMember(site: Site, name: string, role: Role) {
      this.removeMember(site, name);
      site.shares.push({ principal: personOf(name).in(acme), role });
    },
    removeMember(site: Site, name: string) {
      const principal: Principal = personOf(name).in(acme);
      site.shares = site.shares.filter((share) => share.principal !== principal);
    },
  };
}

/** A request that sends something, also as a stream. */
export const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  ({ method: "POST", body, headers, duplex: "half" }) as RequestInit;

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
    // Nobody signs in at the made-up Agent Access: that page is where it ends.
    const ends = () => new URL(this.visited.at(-1) as string).pathname === "/access/signin";
    for (let hops = 0; response.status === 303 && !ends(); hops++) {
      if (hops > 8) throw new Error(`Too many redirects: ${this.visited.slice(-4).join(" -> ")}`);
      const from = this.visited.at(-1);
      response = await this.once(new URL(response.headers.get("location") ?? "", from).href);
    }
    return response;
  }

  /** With a cookie from `cookieOf`. */
  signInToConsole(cookie: string) {
    const [name = "", value = ""] = cookie.split("=");
    this.cookies.set(new URL(this.test.config.appOrigin).host, new Map([[name, value]]));
  }
}
