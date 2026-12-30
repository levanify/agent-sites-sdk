import { describe, expect, test } from "vitest";
import { actor } from "./crowd.ts";
import { acme, ann, bob, eve, gus, member, setup } from "./sites-support.ts";

describe("sharing", () => {
  test("only an owner shares, and somebody always owns it", async () => {
    const { sites, newSite, share } = await setup();
    const { id } = await newSite();
    await share(id, bob, "editor");
    const own = { principal: member(eve), role: "owner" } as const;
    await expect(sites.share(bob, id, own)).rejects.toMatchObject({ code: "not_found" });
    for (const attempt of [
      () => sites.unshare(ann, id, member(ann)),
      () => sites.share(ann, id, { principal: member(ann), role: "editor" }),
    ])
      await expect(attempt()).rejects.toMatchObject({ code: "conflict" });
    await expect(
      sites.share(ann, id, { principal: "everyone", role: "editor" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await sites.share(ann, id, own);
    await sites.unshare(eve, id, member(ann));
    await expect(sites.get(ann, id)).rejects.toMatchObject({ code: "not_found" });
    await sites.unshare(eve, id, member(bob));
    await expect(sites.get(bob, id)).rejects.toMatchObject({ code: "not_found" });
  });

  test("two owners who remove each other at once leave one", async () => {
    const { sites, newSite } = await setup();
    const { id } = await newSite();
    await sites.share(ann, id, { principal: member(bob), role: "owner" });
    const both = await Promise.allSettled([
      sites.unshare(ann, id, member(bob)),
      sites.unshare(bob, id, member(ann)),
    ]);
    expect(both.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  test("a guest from outside gets in with an invitation, while the organization allows it", async () => {
    const { people, sites, newSite } = await setup();
    const { id } = await newSite();
    const { listed } = await people.call("invite", {
      ...{ person: ann.userId, organization: acme, email: gus.identity.person.email },
      ...{ about: "Beijing trip", returnTo: `http://localhost:8787/sites/${id}` },
    });
    await sites.share(ann, id, { principal: listed.principal, role: "editor" });
    const role = async () =>
      sites.get(await actor(people, gus.userId), id).then(
        (site) => site.role,
        () => null,
      );
    expect(await role()).toBeNull();
    people.accept(listed.principal, gus.userId);
    expect(await role()).toBe("editor");
    people.setRules(acme, { shareOutside: false });
    expect(await role()).toBeNull();
  });
});

test("activity is for editors", async () => {
  const { sites, later, newSite, share, open } = await setup();
  const site = await newSite();
  await share(site.id, bob, "editor");
  await sites.unshare(ann, site.id, member(bob));
  await share(site.id, bob, "viewer");
  later(1);
  await open(site.id);

  const entries = await sites.activity(ann, site.id);
  expect(entries[0]).toMatchObject({
    at: "2027-01-15T08:01:00.000Z",
    by: { origin: "member", label: "ann" },
  });
  expect(entries.map(({ action }) => action).sort()).toEqual([
    ...["sharing.changed", "sharing.changed", "sharing.changed", "sharing.changed"],
    ...["site.created", "version.committed"],
  ]);
  expect(entries[0]?.detail).toEqual({ principal: "everyone", name: "Everyone", role: "viewer" });
  expect(entries.map(({ detail }) => detail)).toContainEqual({
    ...{ principal: member(bob), name: "bob", role: null },
  });
  await expect(sites.activity(bob, site.id)).rejects.toMatchObject({ code: "not_found" });
});

test("reports reach the admins of its organization, and not the people who run the site", async () => {
  const { people, sites, later, newSite, open } = await setup();
  const site = await newSite();
  await open(site.id);
  const before = await sites.activity(ann, site.id);
  await sites.unchecked.record(site.id, { kind: "visitor", visitorId: "v" }, "reported", {
    reason: "spam",
    path: "/",
  });
  later(1);
  await sites.unchecked.record(site.id, eve, "reported", { reason: "rude", path: "/" });
  expect(await sites.activity(ann, site.id)).toEqual(before);

  const reports = await sites.reports(ann);
  expect(reports).toHaveLength(2);
  expect(reports[0]?.by.id).toBe(`user:${eve.userId}`);
  expect(reports[1]).toEqual({
    at: "2027-01-15T08:00:00.000Z",
    by: { origin: "visitor", id: "visitor:v", label: "Visitor" },
    action: "reported",
    detail: { reason: "spam", path: "/" },
    site: { id: site.id, name: site.name, slug: site.slug },
  });
  await expect(sites.reports(bob)).rejects.toMatchObject({ code: "forbidden" });
  // The admin of another organization hears nothing of it.
  people.join(gus.userId, people.organization("Other"), "admin");
  expect(await sites.reports(await actor(people, gus.userId))).toEqual([]);
});

test("a flood of reports about one site leaves the others in the admin's list", async () => {
  const { sites, later, newSite } = await setup();
  const quiet = await newSite("Quiet");
  const loud = await newSite("Loud");
  const visitor = { kind: "visitor", visitorId: "v" } as const;
  await sites.unchecked.record(quiet.id, visitor, "reported", { reason: "phishing", path: "/" });
  for (let n = 1; n <= 210; n++) {
    later(1);
    await sites.unchecked.record(loud.id, visitor, "reported", {
      reason: `spam ${n}`,
      path: "/",
    });
  }
  const reports = await sites.reports(ann);
  expect(reports.map(({ detail }) => detail.reason)).toEqual([
    ...["spam 210", "spam 209", "spam 208", "spam 207", "spam 206"],
    "phishing",
  ]);
});
