/**
 * What an older server stored must work on this one. The texts here are what version 1 wrote. Never
 * edit them to make a test pass: every server that is running has them in its database.
 */
import { expect, test } from "vitest";
import { sql } from "../src/db/sql.ts";
import { ann, setup } from "./sites-support.ts";

/** As if none of the fields that have a default had existed when it was stored. */
const OLD_MANIFEST = JSON.stringify({
  format: 1,
  name: "Trip",
  collections: { stops: { access: { read: "anyone" } }, notes: {} },
  sources: { weather: { url: "https://api.example.com/weather", into: "notes" } },
});

test("a version stored before site.json had today's fields still works", async () => {
  const { context, ports, sites, transfer, newSite } = await setup();
  const { id } = await newSite();
  await ports.control.batch([
    sql`UPDATE versions SET manifest = ${OLD_MANIFEST} WHERE site_id = ${id}`,
  ]);

  const { manifest } = await sites.readVersion(await sites.get(ann, id));
  expect(manifest).toMatchObject({
    description: "",
    hosts: [],
    collections: {
      stops: { access: { read: "anyone", create: "editor" } },
      notes: { access: { read: "editor" } },
    },
    sources: { weather: { mode: "snapshot", timezone: "UTC", headers: {}, prune: true } },
  });
  const published = await sites.publish(ann, id, 1);
  expect(published).toMatchObject({ site: { liveVersion: 1 }, hostsAwaitingApproval: [] });
  const stats = await context.services.data.stats({
    siteId: id,
    manifest,
    actor: ann,
    membership: "owner",
  });
  expect(stats.map(({ collection }) => collection)).toEqual(["stops", "notes"]);
  const link = await transfer.createDownload(ann, id, { includeData: true });
  expect(link.url).toContain("/transfer/");
});
