/** Sites with sources, where outside services answer what a test says. */
import { Manifest } from "@agent-sites/format";
import { afterEach, beforeEach, vi } from "vitest";
import { atLeast } from "../src/actors.ts";
import type {
  Actor,
  DocumentData,
  Role,
  Services,
  SitesService,
  SiteWithRole,
  UncheckedSites,
  Version,
  Write,
} from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import { all, sql } from "../src/db/sql.ts";
import { SiteError } from "../src/errors.ts";
import type { Context } from "../src/platform.ts";
import type { Outbound } from "../src/ports.ts";
import { createActivity } from "../src/sites/activity.ts";
import { createSources } from "../src/sources/index.ts";
import { publishSources } from "../src/sources/schedule.ts";
import { ann, crowd } from "./crowd.ts";
import { fake, type TestPorts, testConfig, testPorts } from "./support.ts";

export const owner = { ...ann, userId: "u1", name: "Long" };
export const editor: Actor = { ...owner, userId: "u2" };
export const viewer: Actor = { ...owner, userId: "u3" };
export const agent = (scopes: ("read" | "write")[]): Actor => ({
  ...owner,
  kind: "agent",
  clientId: "c1",
  clientName: "Codex",
  scopes,
  organization: null,
});
const ROLES: Record<string, Role> = { u1: "owner", u2: "editor", u3: "viewer" };
export const URL_A = "https://api.example.com/data";

export let ports: TestPorts;
export let context: Context;
export let manifests: Record<string, Manifest>;
export let writes: Write[][];
export let requests: Request[];
/** What outside services answer. */
export const network: { respond: Outbound } = { respond: async () => json({ ok: true }) };

export const json = (value: unknown, init?: ResponseInit) => Response.json(value, init);
export const later = (ms: number) => {
  ports.clock = new Date(ports.clock.getTime() + ms);
};
export const MINUTE = 60_000;

export function manifest(sources: Record<string, object>): Manifest {
  return Manifest.parse({ format: 1, name: "Trip", collections: { items: {} }, sources });
}

export const publish = (siteId: string, published: Manifest) =>
  ports.control.batch(publishSources(siteId, published, ports.now()));

/** A published site with the given sources. */
export async function site(id: string, sources: Record<string, object>, trashed = false) {
  manifests[id] = manifest(sources);
  const at = ports.now().toISOString();
  await ports.control.batch([
    sql`INSERT INTO sites (id, slug, name, draft_version, live_version, created_at, updated_at, trashed_at)
      VALUES (${id}, ${id}, ${id}, 1, 1, ${at}, ${at}, ${trashed ? at : null})`,
  ]);
  await publish(id, manifests[id]);
}

export const activity = async () => {
  const rows = await all<{ action: string; detail: string }>(
    ports.control,
    sql`SELECT action, detail FROM activity ORDER BY rowid`,
  );
  return rows.map(({ action, detail }) => ({ action, detail: JSON.parse(detail) }));
};
export const documents = async (siteId = "s1") => {
  const rows = await all<{ id: string; data: string; author_id: string; rev: number }>(
    ports.siteData(siteId),
    sql`SELECT * FROM documents WHERE site_id = ${siteId} ORDER BY id`,
  );
  return rows.map((row) => ({ ...row, data: JSON.parse(row.data) as DocumentData }));
};
export const status = async (name = "feed", siteId = "s1") => {
  const found = (await context.services.sources.status(owner, siteId)).find((s) => s.name === name);
  if (!found) throw new Error("no such source");
  return found;
};
export const refresh = (name = "feed", actor: Actor = owner) =>
  context.services.sources.refresh(actor, "s1", name);

beforeEach(async () => {
  requests = [];
  writes = [];
  manifests = {};
  network.respond = async () => json({ ok: true });
  ports = await testPorts(async (request) => {
    requests.push(request);
    return network.respond(request);
  });
  context = {
    ports,
    config: { ...testConfig, appOrigin: "https://app.test.dev", sitesHost: "sites.test.dev" },
    people: crowd().people,
    services: {} as Services,
  };
  const { services } = context;
  services.sources = createSources(context);
  services.sites = fake<SitesService>({
    async get(actor, siteId, minimum = "viewer") {
      const role = actor.kind === "system" ? "owner" : "userId" in actor && ROLES[actor.userId];
      if (!manifests[siteId] || !role || !atLeast(role, minimum))
        throw new SiteError("not_found", "no such site");
      return { id: siteId, role, liveVersion: 1, draftVersion: 1 } as SiteWithRole;
    },
    unchecked: fake<UncheckedSites>({
      version: async (siteId) => ({ manifest: manifests[siteId] }) as Version,
      record: createActivity(context).record,
    }),
  });
  services.data = createData(context);
  const { write } = services.data;
  services.data.write = (ctx, batch) => {
    writes.push(batch);
    return write(ctx, batch);
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

export const snapshot = { url: URL_A, into: "items" };
export const rows = { url: URL_A, into: "items", mode: "rows", items: "data.list", key: "id" };
