/** The real sites, transfer, data and sources services, with a small fake for sign-in. */
import type { Actor, AgentActor, Services, User, UserActor } from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import type { Context } from "../src/platform.ts";
import { createSites } from "../src/sites/index.ts";
import { createTransfer } from "../src/sites/transfer.ts";
import { createSnapshots } from "../src/snapshots/index.ts";
import { createSources } from "../src/sources/index.ts";
import { createWebhooks } from "../src/webhooks/index.ts";
import { type TestPorts, testConfig, testPorts } from "./support.ts";

export const person = (name: string): UserActor => ({
  kind: "user",
  userId: `u_${name}`,
  name,
  email: `${name}@example.com`,
  guest: false,
});
export const ann = person("ann");
export const bob = person("bob");
export const eve = person("eve");

export const agentOf = (user: UserActor, limits: Partial<AgentActor> = {}): AgentActor => ({
  ...user,
  kind: "agent",
  clientId: "client_1",
  clientName: "Codex",
  scopes: ["read", "write", "publish"],
  siteIds: null,
  ...limits,
});

export const manifest = (extra: object = {}) =>
  JSON.stringify({ format: 1, name: "Trip", ...extra });

export const start = [
  { path: "site.json", content: manifest() },
  { path: "index.html", content: "<h1>Hello</h1>" },
];

export async function setup(given?: TestPorts) {
  const ports = given ?? (await testPorts());
  const users: User[] = [ann, bob, eve].map((user) => ({
    id: user.userId,
    name: user.name,
    email: user.email,
    isAdmin: user === ann,
    guest: user.guest,
  }));
  const context: Context = {
    ...{ ports, config: testConfig, access: null },
    services: {} as Services,
  };
  context.services = {
    auth: {
      user: async (id: string) => users.find((user) => user.id === id) ?? null,
      currentActor: async (actor: Actor) => actor,
    },
  } as Services;
  context.services.sources = createSources(context);
  context.services.webhooks = createWebhooks(context);
  context.services.data = createData(context);
  context.services.sites = createSites(context);
  context.services.snapshots = createSnapshots(context);
  context.services.transfer = createTransfer(context);
  const { sites, transfer } = context.services;
  const later = (minutes: number) => {
    ports.clock = new Date(ports.clock.getTime() + minutes * 60_000);
  };
  /** A site of Ann's with one version. */
  const newSite = async (name = "Beijing trip") => {
    const site = await sites.create(ann, { name });
    await sites.commit(ann, site.id, { baseVersion: 0, changes: start, message: "start" });
    return site;
  };
  /** Invite someone, who accepts. */
  const share = async (siteId: string, user: UserActor, role: "editor" | "viewer") => {
    const { url } = await sites.invite(ann, siteId, { email: user.email, role });
    await sites.acceptInvite(user, url.split("/").at(-1) as string);
  };
  return { context, ports, sites, transfer, later, newSite, share };
}
