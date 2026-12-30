/** A made-up server for the console tests and the preview. Only what the console calls is there. */
import type { People } from "@agent-access/client";
import { Manifest } from "@agent-sites/format";
import type {
  DataService,
  Document,
  Services,
  SitesService,
  SiteWithRole,
  SourcesService,
  TransferService,
  UncheckedSites,
  Version,
} from "../src/contracts.ts";
import { SiteError } from "../src/errors.ts";
import type { Context } from "../src/platform.ts";
import type { Ports } from "../src/ports.ts";
import { ann, crowd } from "./crowd.ts";
import { testConfig } from "./support.ts";

export const NOW = new Date("2027-01-15T08:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const byCodex = { origin: "agent", id: `user:${ann.userId}`, label: "ann via Codex" } as const;
const byClaude = {
  origin: "agent",
  id: `user:${ann.userId}`,
  label: "ann via Claude Code",
} as const;
const byLong = { origin: "member", id: `user:${ann.userId}`, label: "ann" } as const;
const byAnn = { origin: "agent", id: "user:user_ann", label: "Ann via Claude" } as const;
const visitor = { origin: "visitor", id: "visitor:v1", label: "Visitor" } as const;
const weather = { origin: "source", id: "source:weather", label: "Source weather" } as const;

const liveManifest = Manifest.parse({
  format: 1,
  name: "China trip 2027",
  collections: {
    stops: {
      description: "Places to go, one per entry",
      access: { read: "anyone", create: "viewer", update: "viewer" },
    },
    forecast: { access: { read: "anyone" } },
  },
  sources: {
    weather: {
      url: "https://api.weather.example/v1/beijing",
      headers: { "x-api-key": "{{secret:WEATHER_KEY}}" },
      schedule: "0 6 * * *",
      into: "forecast",
    },
  },
  hosts: ["tile.openstreetmap.org"],
});
const draftManifest = Manifest.parse({
  ...liveManifest,
  collections: {
    ...liveManifest.collections,
    comments: { access: { read: "anyone", create: "anyone", update: "author", delete: "author" } },
  },
  sources: {
    ...liveManifest.sources,
    trains: {
      url: "https://rail.example/timetable",
      headers: { authorization: "Bearer {{secret:RAIL_TOKEN}}" },
      into: "forecast",
    },
  },
  hosts: ["tile.openstreetmap.org", "fonts.example.net"],
});

function site(id: string, slug: string, name: string, more: Partial<SiteWithRole>): SiteWithRole {
  return {
    id,
    slug,
    name,
    organization: "org_0001",
    shares: [],
    role: more.role ?? "owner",
    visibility: "private",
    draftVersion: 1,
    liveVersion: 1,
    createdAt: ago(60 * 24 * 30),
    updatedAt: ago(120),
    url: `https://${slug}.sites.example.org`,
    draftUrl: `https://${slug}--draft.sites.example.org`,
    lastChange: { by: byCodex, at: ago(120) },
    ...more,
  };
}

const SITES = [
  site("site_trip", "china-trip", "China trip 2027", {
    draftVersion: 9,
    liveVersion: 7,
    visibility: "public",
  }),
  site("site_rota", "kitchen-rota", "Kitchen rota", {
    draftVersion: 2,
    liveVersion: null,
    lastChange: { by: byClaude, at: ago(60 * 26) },
  }),
  site("site_books", "book-club", "Book club", {
    role: "editor",
    draftVersion: 4,
    liveVersion: 4,
    lastChange: { by: byAnn, at: ago(60 * 24 * 9) },
  }),
  site("site_viewer", "quarterly-numbers", "Quarterly numbers", {
    role: "viewer",
    visibility: "organization",
    draftVersion: 3,
    liveVersion: 2,
    lastChange: { by: byAnn, at: ago(60 * 24 * 40) },
  }),
];

const MESSAGES = [
  "First version with a day-by-day plan",
  "Add the map",
  "Bigger text for the phone",
  "Let the family add stops",
  "Weather for each city, refreshed every morning",
  "Fix the date of the Xi'an train",
  "Sort stops by time",
  "Add train times",
  "Comments under each stop, and train times from the railway",
];

const STOPS = [
  { title: "Summer Palace", day: 2, time: "09:30", booked: true, note: "Enter by the east gate" },
  { title: "Peking duck at Siji Minfu", day: 2, time: "18:00", booked: false },
  { title: "Terracotta Army", day: 5, time: "08:00", booked: true, tags: ["museum", "outdoors"] },
  { title: "City wall by bicycle", day: 5, time: "16:30", booked: false, note: "Closes at 18:00" },
];

/** `me` is a server with an owner key, whose only person is its owner. */
export type Scenario = "full" | "empty" | "member" | "signed-out" | "me";

export interface Fixture {
  context: Context;
  /** Every call that changes something: name and arguments without the actor. */
  calls: [string, ...unknown[]][];
}

/** `localhost` in the address of the app unless `appOrigin` says otherwise. */
export function fixture(scenario: Scenario = "full", appOrigin = testConfig.appOrigin): Fixture {
  const calls: Fixture["calls"] = [];
  const called = (name: string, ...values: unknown[]) => void calls.push([name, ...values]);
  const isAdmin = scenario !== "member";
  const mine = scenario === "empty" ? [] : SITES;
  const find = (id: string, minimum?: string) => {
    const found = mine.find((entry) => entry.id === id);
    if (!found || (minimum === "editor" && found.role === "viewer"))
      throw new SiteError("not_found", `There is no site "${id}" that you can open.`);
    return found;
  };
  const version = (id: string, number: number): Version => ({
    number,
    message: MESSAGES[number - 1] ?? "",
    by: number % 3 === 0 ? byClaude : number === 4 ? byLong : byCodex,
    createdAt: ago(120 + (find(id).draftVersion - number) * 60 * 21),
    files: {},
    manifest:
      id !== "site_trip"
        ? Manifest.parse({ format: 1, name: "x" })
        : number > 7
          ? draftManifest
          : liveManifest,
  });

  const sites: Partial<SitesService> = {
    list: async () => mine,
    get: async (_actor, id, minimum) => find(id, minimum),
    readVersion: async (site, number = site.draftVersion) => version(site.id, number),
    history: async (_actor, id) => {
      const { draftVersion, liveVersion } = find(id, "editor");
      return Array.from({ length: draftVersion }, (_, index) => {
        const { files: _files, manifest: _manifest, ...rest } = version(id, draftVersion - index);
        return { ...rest, fileCount: 4 + rest.number, live: rest.number === liveVersion };
      });
    },
    unchecked: {
      approvedHosts: async (id: string) => (id === "site_trip" ? ["tile.openstreetmap.org"] : []),
    } as UncheckedSites,
    activity: async (_actor, id) => {
      find(id, "editor");
      return [
        {
          at: ago(120),
          by: byCodex,
          action: "version.committed",
          detail: { version: 9, files: 13 },
        },
        {
          at: ago(300),
          by: byLong,
          action: "sharing.changed",
          detail: { principal: "everyone", name: "Everyone", role: "viewer" },
        },
        {
          at: ago(400),
          by: byLong,
          action: "version.published",
          detail: { version: 7, previous: 6 },
        },
        {
          at: ago(500),
          by: byLong,
          action: "sharing.changed",
          detail: { principal: "invite:inv_1", name: "ba@example.com", role: "viewer" },
        },
        {
          at: ago(600),
          by: byCodex,
          action: "source.refreshed",
          detail: { source: "weather", state: "failed" },
        },
      ];
    },
    reports: async () => {
      if (!isAdmin) throw new SiteError("forbidden", "Only an admin can read these.");
      return [
        {
          at: ago(180),
          by: visitor,
          action: "reported",
          detail: { reason: "This page asks for my bank password.", path: "/" },
          site: { id: "site_x", name: "Account check", slug: "account-check" },
        },
      ];
    },
    listTrash: async () =>
      scenario === "empty" ? [] : [site("site_old", "garden-plan", "Garden plan", {})],
    approvePublication: async (_actor, id, draft, live, address) => {
      called("approvePublication", id, draft, live, address);
    },
    publish: async (_actor, id, number, expected) => {
      called("publish", id, number, expected);
      return {
        site: find(id, "editor"),
        version: number,
        access: [],
        hostsAwaitingApproval: [],
        secretsMissing: [],
        consoleUrl: "",
      };
    },
    share: async (_actor, id, share) => called("share", id, share),
    unshare: async (_actor, id, principal) => called("unshare", id, principal),
    setHostApproval: async (_actor, ...values) => called("setHostApproval", ...values),
    rename: async (_actor, id, input) => {
      called("rename", id, input);
      if (input.slug === "taken")
        throw new SiteError("conflict", `The address "taken" is taken. Choose another one.`);
      return find(id);
    },
    trash: async (_actor, id) => called("trash", id),
    restore: async (_actor, id) => {
      called("restore", id);
      return find("site_trip");
    },
  };

  const data: Partial<DataService> = {
    stats: async (ctx) => [
      ...Object.keys(ctx.manifest.collections).map((collection) => ({
        collection,
        documents: collection === "stops" ? 64 : 1,
        undeclared: false,
      })),
      ...(ctx.siteId === "site_trip"
        ? [{ collection: "old_votes", documents: 12, undeclared: true }]
        : []),
    ],
    query: async (_ctx, _collection, query) => ({
      documents: STOPS.map(
        (stop, index): Document => ({
          id: `doc_${index}`,
          rev: 1,
          data: stop,
          createdAt: ago(1000 + index),
          updatedAt: ago(90 + index * 700),
          by: [byLong, visitor, byAnn, weather][index] ?? byLong,
          mine: false,
          outside: index > 0,
        }),
      ),
      nextCursor: query.cursor ? null : "next/50?",
      total: 64,
    }),
  };

  const sources: Partial<SourcesService> = {
    status: async (_actor, id) =>
      id === "site_trip"
        ? [
            {
              name: "weather",
              schedule: "0 6 * * *",
              nextRunAt: new Date(NOW.getTime() + 22 * 3_600_000).toISOString(),
              lastRunAt: ago(120),
              state: "failed",
              message: "api.weather.example answered 503. It is tried again on schedule.",
            },
            {
              name: "exchange-rates",
              schedule: null,
              nextRunAt: null,
              lastRunAt: ago(60 * 30),
              state: "ok",
              message: "Stored 1 entry.",
            },
          ]
        : [],
    refresh: async (_actor, id, name) => {
      called("refresh", id, name);
      return {
        name,
        schedule: null,
        nextRunAt: null,
        lastRunAt: ago(0),
        state: name === "weather" ? "failed" : "ok",
        message: "",
      };
    },
    listSecrets: async (_actor, id) => {
      if (find(id).role !== "owner") throw new SiteError("forbidden", "Only the owner can.");
      return id === "site_trip"
        ? [{ name: "WEATHER_KEY", host: "api.weather.example", createdAt: ago(60 * 24 * 12) }]
        : [];
    },
    setSecret: async (_actor, ...values) => called("setSecret", ...values),
    deleteSecret: async (_actor, ...values) => called("deleteSecret", ...values),
  };

  const transfer: Partial<TransferService> = {
    createDownload: async (_actor, id, input) => {
      called("createDownload", id, input);
      return { url: `${appOrigin}/transfer/token123`, expiresAt: ago(-15) };
    },
    importSite: async (_actor, archive, input) => {
      called("importSite", archive.length, input);
      return find("site_trip");
    },
  };

  const { people, acme } = crowd({ ...testConfig, appOrigin });
  people.join(ann.userId, acme, isAdmin ? "admin" : "member");
  people.who = async () => (scenario === "signed-out" ? null : people.identity(ann.userId));
  const alone: Pick<People, "kind" | "connecting"> = {
    kind: "me",
    connecting: async () => ({
      ...{ address: `${appOrigin}/mcp`, page: null, key: "me_9f3kq0m1x7" },
    }),
  };
  const context: Context = {
    services: { sites, data, sources, transfer } as Services,
    config: { ...testConfig, appOrigin },
    people: scenario === "me" ? { ...people, ...alone } : people,
    ports: { now: () => NOW } as Ports,
  };
  return { context, calls };
}
