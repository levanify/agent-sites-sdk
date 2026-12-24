import { expect, test } from "vitest";
import type { DataContext, Write } from "../src/contracts.ts";
import { agent, dataFixture, user, visitor } from "./data-fixture.ts";
import { ann, bob, setup } from "./mcp-support.ts";

const access = { read: "anyone", create: "anyone" };
const creates = (n: number): Write[] =>
  Array.from({ length: n }, () => ({ op: "create", collection: "c", data: {} }));

test("people without a role may write so much a minute, by whatever way they come", async () => {
  const { data, as, ports } = await dataFixture({ c: { access } });
  const write = (who: DataContext, n: number) =>
    data.write(who, creates(n)).then(
      () => "stored",
      ({ code, details }) => `${code} ${details.retryAfterSeconds}`,
    );
  const eve = as(user("eve"));
  const evesAgent = as(agent("eve", ["write"]));
  expect(await write(eve, 40)).toBe("stored");
  expect(await write(evesAgent, 20)).toBe("stored");
  expect(await write(evesAgent, 1)).toBe("too_many 60");
  expect(await write(as(visitor("v")), 60)).toBe("stored");
  // What was refused is not stored, and does not use up the site's share: 120 of 600 so far.
  for (let i = 0; i < 8; i++) expect(await write(as(visitor(`v${i}`)), 60)).toBe("stored");
  expect(await write(as(visitor("late")), 1)).toBe("too_many 60");
  for (const role of ["viewer", "editor", "owner"] as const)
    expect(await write(as(agent(role, ["write"]), role), 100)).toBe("stored");
  expect((await data.query(as(visitor("v")), "c", {})).total).toBe(900);
  ports.clock = new Date(ports.clock.getTime() + 60_000);
  expect(await write(evesAgent, 60)).toBe("stored");
});

test("a stranger's agent is a stranger over MCP: marked as a visitor, and limited", async () => {
  const { context, connect } = await setup();
  const { sites } = context.services;
  const { id } = await sites.create(ann, { name: "Open" });
  const content = JSON.stringify({ format: 1, name: "Open", collections: { c: { access } } });
  const { number } = await sites.commit(ann, id, {
    baseVersion: (await sites.get(ann, id)).draftVersion,
    message: "Open it",
    changes: [
      { path: "site.json", content },
      { path: "index.html", content: "hi" },
    ],
  });
  await sites.publish(ann, id, number);
  await sites.setVisibility(ann, id, "public");

  const stranger = await connect(bob);
  const write = (n: number) =>
    stranger.call("write_data", {
      site: id,
      writes: creates(n),
    });
  const first = await write(50);
  expect(first.text).not.toContain("limit");
  expect(first.isError).toBe(false);
  const refused = await write(50);
  expect(refused.isError).toBe(true);
  expect(refused.text).toMatch(/minute/);
  const manifest = (await sites.unchecked.version(id, number)).manifest;
  const stored = await context.services.data.query(
    { siteId: id, manifest, actor: ann, membership: "owner" },
    "c",
    {},
  );
  expect(stored.total).toBe(50);
  expect(stored.documents[0]).toMatchObject({ outside: true, by: { origin: "visitor" } });
});
