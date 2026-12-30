/** The same few people in every test. Each call makes them anew, with the same ids. */
import type { Principal } from "@agent-access/client";
import { type Pretend, pretendPeople } from "@agent-access/client/testing";
import { asUser } from "../src/actors.ts";
import { type AgentActor, SCOPES, type UserActor } from "../src/contracts.ts";
import type { Config } from "../src/ports.ts";
import { testConfig } from "./support.ts";

/** Ann, Bob and Eve are colleagues at Acme, whose admin is Ann. Gus is in no organization. */
export function crowd({ appOrigin }: Config = testConfig) {
  const people = pretendPeople({
    origin: appOrigin,
    resource: `${appOrigin}/mcp`,
    scopes: SCOPES,
  });
  const acme = people.organization("Acme");
  const [ann, bob, eve] = [
    people.person("ann", acme),
    people.person("bob", acme),
    people.person("eve", acme),
  ];
  people.join(ann.id, acme, "admin");
  const gus = people.person("gus");
  return { people, acme, ann, bob, eve, gus };
}

/** Somebody as they are now. Who they were stays as it was. */
export async function actor(people: Pretend, id: string): Promise<UserActor> {
  const identity = await people.identity(id);
  if (!identity) throw new Error(`There is no ${id}.`);
  return asUser(identity);
}

const first = crowd();
export const { acme } = first;
export const [ann, bob, eve, gus] = await Promise.all([
  actor(first.people, first.ann.id),
  actor(first.people, first.bob.id),
  actor(first.people, first.eve.id),
  actor(first.people, first.gus.id),
]);

/** As a colleague's shares name them. */
export const member = (user: UserActor): Principal => `member:${acme}:${user.userId}`;

/** As Agent Access hands them over: of one organization, without what is the person's alone. */
export const agentOf = (user: UserActor, limits: Partial<AgentActor> = {}): AgentActor => {
  const { organizations, principals } = user.identity;
  const organization = organizations[0]?.id ?? null;
  const own = (principal: Principal) => /^(person|invite):/.test(principal);
  return {
    ...user,
    identity: {
      ...user.identity,
      organizations: organizations.slice(0, 1),
      principals: principals.filter((principal) => own(principal) === (organization === null)),
    },
    kind: "agent",
    clientId: "client_1",
    clientName: "Codex",
    scopes: [...SCOPES],
    organization,
    ...limits,
  };
};
