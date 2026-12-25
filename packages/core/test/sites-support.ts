/** The real services, with people who are made up. */
import type { UserActor } from "../src/contracts.ts";
import { type Context, createPlatform } from "../src/platform.ts";
import { ann, crowd, member } from "./crowd.ts";
import { type TestPorts, testConfig, testPorts } from "./support.ts";

export { acme, agentOf, ann, bob, eve, gus, member } from "./crowd.ts";

export const manifest = (extra: object = {}) =>
  JSON.stringify({ format: 1, name: "Trip", ...extra });

export const start = [
  { path: "site.json", content: manifest() },
  { path: "index.html", content: "<h1>Hello</h1>" },
];

export async function setup(given?: TestPorts) {
  const ports = given ?? (await testPorts());
  const { people } = crowd();
  const { services } = createPlatform(ports, testConfig, people);
  const context: Context = { ports, config: testConfig, people, services };
  const { sites, transfer } = services;
  const later = (minutes: number) => {
    ports.clock = new Date(ports.clock.getTime() + minutes * 60_000);
  };
  /** A site of Ann's with one version. */
  const newSite = async (name = "Beijing trip") => {
    const site = await sites.create(ann, { name });
    await sites.commit(ann, site.id, { baseVersion: 0, changes: start, message: "start" });
    return site;
  };
  const share = (siteId: string, user: UserActor, role: "editor" | "viewer") =>
    sites.share(ann, siteId, { principal: member(user), role });
  /** To everyone on the internet. */
  const open = (siteId: string) =>
    sites.share(ann, siteId, { principal: "everyone", role: "viewer" });
  return { context, people, ports, sites, transfer, later, newSite, share, open };
}
