/**
 * What is true after any steps by anybody. `RUNS` sets how many random stories are tried, and a failure
 * prints the shortest story that breaks a rule, with the seed that repeats it.
 */
import * as fc from "fast-check";
import { expect, test } from "vitest";
import type { Actor, Role, UserActor } from "../src/contracts.ts";
import { SiteError } from "../src/errors.ts";
import { agentOf, ann, bob, eve, gus, member, setup } from "./sites-support.ts";

const runs = { numRuns: Number(process.env.RUNS ?? 40) };
const timeout = 20_000 + runs.numRuns * 150;
const people = { ann, bob, eve, gus };
type Name = keyof typeof people;
const one = <const T>(...from: T[]) => fc.constantFrom(...from);

/** Mostly the owner and an editor, or most steps would only be refused. */
const who = one<Name>("ann", "ann", "bob", "bob", "eve", "gus");
const by = fc.record({ who, as: one("person", "person", "agent", "reader", "kit", "kit") });
const step = fc.oneof(
  fc.record({ do: one("commit"), by, behind: one(0, 0, 0, 1) }),
  fc.record({ do: one("approve"), by, stale: one(false, false, true) }),
  fc.record({
    do: one("publish"),
    by,
    version: one("newest", "newest", "first"),
    expected: one("right", "right", "none", "old draft", "old live"),
  }),
  fc.record({ do: one("trash", "restore"), by }),
  fc.record({ do: one("wait"), minutes: one(6, 11, 31 * 24 * 60) }),
  fc.record({ do: one("role"), of: one("bob", "eve"), role: one("editor", "viewer") }),
);
type Step = typeof step extends fc.Arbitrary<infer S> ? S : never;
type By = { who: Name; as: "person" | "agent" | "reader" | "kit" };

const actorOf = ({ who, as }: By): Actor =>
  as === "person"
    ? people[who]
    : agentOf(people[who], {
        delegated: as === "kit",
        ...(as === "reader" && { scopes: ["read"] }),
      });

/** The rules for one site, told as simply as they can be. */
class Model {
  versions = ["<h1>Hello</h1>"];
  live: number | null = null;
  trashed: number | null = null;
  now = 0;
  roles: Partial<Record<Name, Role>> = { ann: "owner", bob: "editor", eve: "viewer" };
  approvals = new Map<Name, { draft: number; live: number | null; until: number }>();

  edits({ who, as }: By) {
    const role = this.roles[who];
    return as !== "reader" && this.trashed === null && (role === "owner" || role === "editor");
  }

  /** What a publication sends, and whether it may happen. */
  publish(step: Extract<Step, { do: "publish" }>) {
    const draft = this.versions.length;
    const { live } = this;
    const version = step.version === "newest" ? draft : 1;
    const expected = {
      right: { draft, live },
      none: undefined,
      "old draft": { draft: draft - 1, live },
      "old live": { draft, live: (live ?? 0) + 1 },
    }[step.expected];
    const approval = this.approvals.get(step.by.who);
    const approved =
      expected?.draft === version &&
      approval?.draft === version &&
      approval.live === live &&
      approval.until > this.now;
    const current = step.expected === "right" || step.expected === "none";
    const allowed = this.edits(step.by) && current && (step.by.as !== "kit" || approved);
    return { version, expected, allowed };
  }
}

/** Whether it was done. Whatever is not a refusal in our own words is a bug. */
const done = (work: Promise<unknown>) =>
  work.then(
    () => true,
    (error) => {
      if (error instanceof SiteError) return false;
      throw error;
    },
  );

test("after any steps by anybody, only what was allowed has happened", { timeout }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 4, maxLength: 16 }), async (steps) => {
      const { sites, newSite, share, later } = await setup();
      const { id, url } = await newSite();
      const model = new Model();
      await share(id, bob, "editor");
      await share(id, eve, "viewer");

      const take = async (step: Step): Promise<{ allowed: boolean; happened: boolean }> => {
        const draft = model.versions.length;
        switch (step.do) {
          case "commit": {
            const content = `<h1>${draft + 1}</h1>`;
            const allowed = model.edits(step.by) && step.behind === 0;
            if (allowed) model.versions.push(content);
            const input = { baseVersion: draft - step.behind, message: "next" };
            const changes = [{ path: "index.html", content }];
            const work = sites.commit(actorOf(step.by), id, { ...input, changes });
            return { allowed, happened: await done(work) };
          }
          case "approve": {
            const { who, as } = step.by;
            const allowed = model.edits(step.by) && as === "person" && !step.stale;
            const seen = step.stale ? draft + 1 : draft;
            const { live } = model;
            if (allowed) model.approvals.set(who, { draft, live, until: model.now + 10 });
            const actor = actorOf(step.by) as UserActor;
            const work = sites.approvePublication(actor, id, seen, live, url);
            return { allowed, happened: await done(work) };
          }
          case "publish": {
            const { version, expected, allowed } = model.publish(step);
            if (allowed) {
              model.live = version;
              model.approvals.clear();
            }
            const work = sites.publish(actorOf(step.by), id, version, expected);
            return { allowed, happened: await done(work) };
          }
          case "trash": {
            const owns = model.roles[step.by.who] === "owner" && step.by.as !== "reader";
            const allowed = owns && model.trashed === null;
            if (allowed) model.trashed = model.now;
            return { allowed, happened: await done(sites.trash(actorOf(step.by), id)) };
          }
          case "restore": {
            const owns = model.roles[step.by.who] === "owner" && step.by.as !== "reader";
            const kept = model.trashed !== null && model.now - model.trashed < 30 * 24 * 60;
            const allowed = owns && kept;
            if (allowed) model.trashed = null;
            return { allowed, happened: await done(sites.restore(actorOf(step.by), id)) };
          }
          case "wait":
            model.now += step.minutes;
            later(step.minutes);
            return { allowed: true, happened: true };
          case "role": {
            const allowed = model.trashed === null;
            if (allowed) model.roles[step.of] = step.role;
            const work = sites.share(ann, id, {
              ...{ principal: member(people[step.of]), role: step.role },
            });
            return { allowed, happened: await done(work) };
          }
        }
      };

      for (const step of steps) {
        const { allowed, happened } = await take(step);
        expect(happened, JSON.stringify(step)).toBe(allowed);
        const site = await sites.unchecked.find(id);
        if (model.trashed !== null) {
          expect(site).toBeNull();
          continue;
        }
        const { live } = model;
        expect(site).toMatchObject({ draftVersion: model.versions.length, liveVersion: live });
        if (live === null) continue;
        const { files } = await sites.unchecked.version(id, live);
        const page = files["index.html"];
        if (!page) throw new Error("The live version has lost its page.");
        const shown = new TextDecoder().decode(await sites.unchecked.readFile(id, page));
        expect(shown).toBe(model.versions[live - 1]);
      }
    }),
    runs,
  );
});
