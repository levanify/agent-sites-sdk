/** The real sites, transfer and data services, with small fakes for sign-in and sources. */
import type { Manifest } from "@agent-sites/format";
import type { Actor, AgentActor, Services, User, UserActor } from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import type { Context } from "../src/platform.ts";
import { createSites } from "../src/sites/index.ts";
import { createTransfer } from "../src/sites/transfer.ts";
import { testConfig, testPorts } from "./support.ts";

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

export async function setup() {
  const ports = await testPorts();
  const users: User[] = [ann, bob, eve].map((user) => ({
    id: user.userId,
    name: user.name,
    email: user.email,
    isAdmin: user === ann,
    guest: user.guest,
  }));
  const synced: { siteId: string; manifest: Manifest }[] = [];
  const context: Context = { ports, config: testConfig, services: {} as Services };
  context.services = {
    auth: {
      user: async (id: string) => users.find((user) => user.id === id) ?? null,
      currentActor: async (actor: Actor) => actor,
    },
    sources: {
      sync: async (siteId: string, manifest: Manifest) => void synced.push({ siteId, manifest }),
    },
  } as Services;
  context.services.data = createData(context);
  context.services.sites = createSites(context);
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
  return { context, ports, sites, transfer, synced, later, newSite, share };
}
