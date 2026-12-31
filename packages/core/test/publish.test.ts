import { expect, test } from "vitest";
import type { AgentActor, UserActor } from "../src/contracts.ts";
import { sql } from "../src/db/sql.ts";
import { isSiteError } from "../src/errors.ts";
import type { SitesService } from "./promises.ts";
import { agentOf, ann, bob, eve, gus, setup } from "./sites-support.ts";

test("delegated publication is tied to a person, destination, draft and live version", async () => {
  const { newSite, sites, later } = await setup();
  const { id, url } = await newSite();
  const agent = agentOf(ann, { delegated: true });
  const first = { draft: 1, live: null };
  await expect(sites.publish(agent, id, 1)).rejects.toMatchObject({ code: "invalid" });
  await expect(sites.publish(agent, id, 1, first)).rejects.toMatchObject({ code: "conflict" });
  await expect(sites.approvePublication(ann, id, 1, null, `${url}other`)).rejects.toMatchObject({
    code: "conflict",
  });
  await sites.approvePublication(ann, id, 1, null, url);
  later(11);
  await expect(sites.publish(agent, id, 1, first)).rejects.toMatchObject({ code: "conflict" });
  await sites.approvePublication(ann, id, 1, null, url);
  await expect(sites.publish(agent, id, 1, { draft: 2, live: null })).rejects.toMatchObject({
    code: "invalid",
  });
  await expect(sites.publish(agent, id, 1, first)).resolves.toMatchObject({ version: 1 });
  await expect(sites.publish(agent, id, 1, { draft: 1, live: 1 })).rejects.toMatchObject({
    code: "conflict",
  });
});

/** One of `values` for each key, in every combination. */
function* every<const T extends Record<string, readonly unknown[]>>(
  choices: T,
): Generator<{ [K in keyof T]: T[K][number] }> {
  let all: Record<string, unknown>[] = [{}];
  for (const [key, values] of Object.entries(choices))
    all = all.flatMap((chosen) => values.map((value) => ({ ...chosen, [key]: value })));
  yield* all as { [K in keyof T]: T[K][number] }[];
}

/** A site of Ann with two versions, and ways to put it in any state at once. */
async function world() {
  const { sites, ports, newSite, share, open, later, context } = await setup();
  const { id, url } = await newSite();
  await sites.commit(ann, id, {
    ...{ baseVersion: 1, message: "second" },
    changes: [{ path: "index.html", content: "<h1>Two</h1>" }],
  });
  const row = async () => {
    const [found] = await ports.control.batch([sql`SELECT * FROM sites WHERE id = ${id}`]);
    return found?.rows[0] as { live_version: number | null; draft_version: number };
  };
  const reset = (live: number | null) =>
    ports.control.batch([
      sql`UPDATE sites SET live_version = ${live}, draft_version = 2 WHERE id = ${id}`,
      sql`DELETE FROM publish_reviews`,
    ]);
  return { sites, ports, id, url, share, open, later, context, row, reset };
}

test("publishing needs the role, the scope, and what was reviewed: every combination", async () => {
  const { sites, ports, id, url, row, reset, share } = await world();
  await share(id, bob, "editor");
  await share(id, eve, "viewer");
  const review = (live: number | null, change: object = {}) => {
    const right = { person: bob.userId, draft: 2, live: live ?? 0, destination: url, minutes: 10 };
    const { person, draft, live: seen, destination, minutes } = { ...right, ...change };
    const until = new Date(ports.now().getTime() + minutes * 60_000).toISOString();
    return sql`INSERT INTO publish_reviews (site_id, person, draft, live, destination, until_at)
      VALUES (${id}, ${person}, ${draft}, ${seen}, ${destination}, ${until})`;
  };
  const reviews = {
    none: undefined,
    right: {},
    "of an older draft": { draft: 1 },
    "of another live version": { live: 7 },
    "of another address": { destination: `${url}.example.com` },
    "by another person": { person: ann.userId },
    "too long ago": { minutes: 0 },
  } as const;

  const people = { owner: ann, editor: bob, viewer: eve, none: gus } as {
    [role in "owner" | "editor" | "viewer" | "none"]: UserActor;
  };
  let tried = 0;
  let published = 0;
  for (const each of every({
    by: ["person", "agent", "agent through Kit"],
    role: ["owner", "editor", "viewer", "none"],
    scoped: [true, false],
    live: [null, 1, 2],
    version: [1, 2, 3],
    draft: [undefined, 1, 2],
    sawLive: ["as it is", "another"],
    review: Object.keys(reviews) as (keyof typeof reviews)[],
  })) {
    const { by, role, scoped, live, version, draft, sawLive } = each;
    // These make no difference to somebody who is not asked for them.
    if (by === "person" && !scoped) continue;
    if (draft === undefined && sawLive !== "as it is") continue;
    if (by !== "agent through Kit" && each.review !== "none") continue;
    // The review is Bob's, so only he is told apart by it.
    if (by === "agent through Kit" && each.review !== "none" && role !== "editor") continue;

    const person = people[role];
    const actor =
      by === "person"
        ? person
        : agentOf(person, {
            delegated: by === "agent through Kit",
            scopes: scoped ? ["read", "publish"] : ["read", "write"],
          });
    const seen = sawLive === "as it is" ? live : live === 1 ? 2 : 1;
    const expected = draft === undefined ? undefined : { draft, live: seen };
    const given = reviews[each.review];
    await reset(live);
    if (given) await ports.control.batch([review(live, given)]);

    const upToDate = draft === undefined || (draft === 2 && sawLive === "as it is");
    const allowed =
      scoped &&
      (role === "owner" || role === "editor") &&
      version <= 2 &&
      upToDate &&
      (by !== "agent through Kit" || (draft === version && each.review === "right"));

    const answer = await sites.publish(actor, id, version, expected).then(
      () => true,
      (error: unknown) => {
        if (!isSiteError(error)) throw error;
        return false;
      },
    );
    const now = await row();
    expect({ ...each, answer, live: now.live_version }).toEqual({
      ...{ ...each, answer: allowed },
      live: allowed ? version : live,
    });
    tried++;
    if (allowed) published++;
  }
  // Were one of the lists empty, all of the above would hold as well.
  expect({ tried, published }).toEqual({ tried: 1440, published: 51 });
});

test("only a person who may edit approves, and only what they see now: every combination", async () => {
  const { sites, ports, id, url, reset, share } = await world();
  await share(id, bob, "editor");
  await share(id, eve, "viewer");
  let approved = 0;
  for (const { who, by, draft, live, seen, address } of every({
    who: [ann, bob, eve, gus],
    by: ["person", "agent"],
    draft: [1, 2, 3],
    live: [null, 1],
    seen: [null, 1, 2],
    address: [url, `${url}/`, "https://example.com"],
  })) {
    await reset(live);
    const actor = by === "person" ? who : (agentOf(who) as never);
    const allowed =
      by === "person" &&
      (who === ann || who === bob) &&
      draft === 2 &&
      live === seen &&
      address === url;
    const answer = await sites.approvePublication(actor, id, draft, seen, address).then(
      () => true,
      () => false,
    );
    const [kept] = await ports.control.batch([
      sql`SELECT person, draft, live FROM publish_reviews`,
    ]);
    expect({ who: who.name, by, draft, live, seen, address, answer }).toMatchObject({
      answer: allowed,
    });
    expect(kept?.rows).toEqual(allowed ? [{ person: who.userId, draft, live: live ?? 0 }] : []);
    if (allowed) approved++;
  }
  expect(approved).toBe(4);
});

/** What somebody else can do to the same site meanwhile. */
const meanwhile = {
  "a new draft": ({ sites, id }) =>
    sites.commit(ann, id, {
      ...{ baseVersion: 2, message: "third" },
      changes: [{ path: "index.html", content: "<h1>Three</h1>" }],
    }),
  "another publication": ({ sites, id }) => sites.publish(ann, id, 1),
  "the same publication": ({ sites, id, kit }) =>
    sites.publish(kit, id, 2, { draft: 2, live: null }),
  "a new address": ({ sites, id }) => sites.rename(ann, id, { slug: "elsewhere" }),
  "a new name": ({ sites, id }) => sites.rename(ann, id, { name: "Other" }),
  trash: ({ sites, id }) => sites.trash(ann, id),
} satisfies Record<
  string,
  (world: { sites: SitesService; id: string; kit: AgentActor }) => Promise<unknown>
>;

test.each(Object.entries(meanwhile))(
  "of two at once, publishing and %s, both see what they did",
  async (name, other) => {
    const kit = agentOf(ann, { delegated: true });
    for (const actor of [ann, kit]) {
      // At every step of the publication, until it is done.
      for (let at = 0; ; at++) {
        const { sites, ports, id, url, row } = await world();
        await sites.approvePublication(ann, id, 2, null, url);
        const { batch } = ports.control;
        let step = 0;
        let before: Awaited<ReturnType<typeof row>> | undefined;
        ports.control.batch = async (statements) => {
          if (step++ === at) {
            ports.control.batch = batch;
            if ((await row()).live_version) return batch(statements);
            await other({ sites, id, kit });
            before = await row();
          }
          return batch(statements);
        };
        const answer = await sites.publish(actor, id, 2, { draft: 2, live: null }).then(
          () => "published",
          (error: unknown) => (isSiteError(error) ? error.code : String(error)),
        );
        ports.control.batch = batch;
        if (!before) break;
        const after = await row();
        const where = `${name} before step ${at}`;
        // It says that it published only when that is what visitors now get.
        if (answer === "published") expect(after.live_version, where).toBe(2);
        else {
          expect(["conflict", "not_found"], where).toContain(answer);
          expect(after, where).toEqual(before);
        }
      }
    }
  },
);

test("publishing without a review leaves a site alone that is trashed meanwhile", async () => {
  const { sites, ports, id, row } = await world();
  const { batch } = ports.control;
  ports.control.batch = async (statements) => {
    if (statements.some((each) => each.sql.startsWith("UPDATE sites SET live_version"))) {
      ports.control.batch = batch;
      await sites.trash(ann, id);
    }
    return batch(statements);
  };
  await expect(sites.publish(ann, id, 2)).rejects.toMatchObject({ code: "not_found" });
  expect(await row()).toMatchObject({ live_version: null });
});

test("an approval is good for one publication, also after somebody rolled back", async () => {
  const { sites, id, url } = await world();
  const agent = agentOf(ann, { delegated: true });
  await sites.publish(ann, id, 1);
  await sites.approvePublication(ann, id, 2, 1, url);
  await sites.publish(agent, id, 2, { draft: 2, live: 1 });
  await sites.publish(ann, id, 1);
  await expect(sites.publish(agent, id, 2, { draft: 2, live: 1 })).rejects.toMatchObject({
    code: "conflict",
  });
  expect((await sites.get(ann, id)).liveVersion).toBe(1);
});
