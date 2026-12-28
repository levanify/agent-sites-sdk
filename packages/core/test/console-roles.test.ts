/** What the console shows to whom, on the real services. `console.test.ts` uses made-up ones. */
import { expect, test } from "vitest";
import { handleConsole } from "../src/console/index.tsx";
import type { UserActor } from "../src/contracts.ts";
import { createSources } from "../src/sources/index.ts";
import { createWebhooks } from "../src/webhooks/index.ts";
import { ann, bob, eve, manifest, setup as sites, start } from "./sites-support.ts";
import { testConfig } from "./support.ts";

async function setup() {
  const real = await sites();
  const { context } = real;
  let user: UserActor = ann;
  context.services.auth.currentUser = async () => user;
  context.services.sources = createSources(context);
  context.services.webhooks = createWebhooks(context);
  const send = (as: UserActor, path: string, init?: RequestInit) => {
    user = as;
    return handleConsole(context, new Request(testConfig.appOrigin + path, init));
  };
  const open = async (as: UserActor, path: string) => {
    const response = await send(as, path);
    return { status: response.status, html: await response.text() };
  };
  return { ...real, send, open };
}

const withCollection = (name: string) => [
  { path: "site.json", content: manifest({ collections: { [name]: {} } }) },
  ...start.slice(1),
];

test("a draft and who made it are shown to editors only", async () => {
  const { sites, open, share } = await setup();
  const site = await sites.create(ann, { name: "Trip" });
  const commit = (baseVersion: number, name: string) =>
    sites.commit(ann, site.id, { baseVersion, changes: withCollection(name), message: "m" });
  await commit(0, "secret_plans");
  await sites.setVisibility(ann, site.id, "public");
  await share(site.id, bob, "viewer");
  const path = `/sites/${site.slug}`;

  for (const reader of [bob, eve]) {
    const page = await open(reader, path);
    expect(page.status, reader.name).toBe(200);
    expect(page.html, reader.name).not.toContain("secret_plans");
    // Nor anything untrue in its place.
    expect(page.html, reader.name).not.toContain("stores no data");
  }
  expect((await open(ann, path)).html).toContain("secret_plans");

  await sites.publish(ann, site.id, 1);
  await commit(1, "newer_plans");
  const stranger = (await open(eve, path)).html;
  expect(stranger).toContain("secret_plans");
  expect(stranger).not.toContain("newer_plans");
  expect(stranger).not.toContain("ann");
});

test("a new address leads back to the site's page, not to the old address", async () => {
  const { sites, open, send } = await setup();
  await sites.create(ann, { name: "Trip" });
  const response = await send(ann, "/sites/trip", {
    method: "POST",
    headers: { origin: testConfig.appOrigin },
    body: new URLSearchParams({ do: "rename", name: "Trip", slug: "china-2027" }),
  });
  const next = await open(ann, response.headers.get("location") ?? "");
  expect(next.status).toBe(200);
  expect(next.html).toContain("china-2027");
});
