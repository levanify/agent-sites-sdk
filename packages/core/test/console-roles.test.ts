/** What the console shows to whom, on the real services. `console.test.ts` uses made-up ones. */
import { expect, test } from "vitest";
import { handleConsole } from "../src/console/index.tsx";
import type { UserActor } from "../src/contracts.ts";
import { ann, bob, eve, manifest, setup as sites, start } from "./sites-support.ts";
import { testConfig } from "./support.ts";

async function setup() {
  const real = await sites();
  const { context, people } = real;
  const send = (as: UserActor, path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", people.signIn(as.userId));
    return handleConsole(context, new Request(testConfig.appOrigin + path, { ...init, headers }));
  };
  const page = async (as: UserActor, path: string) => {
    const response = await send(as, path);
    return { status: response.status, html: await response.text() };
  };
  return { ...real, send, page };
}

const withCollection = (name: string) => [
  { path: "site.json", content: manifest({ collections: { [name]: {} } }) },
  ...start.slice(1),
];

test("a draft and who made it are shown to editors only", async () => {
  const { sites, page: open, open: publicly, share } = await setup();
  const site = await sites.create(ann, { name: "Trip" });
  const commit = (baseVersion: number, name: string) =>
    sites.commit(ann, site.id, { baseVersion, changes: withCollection(name), message: "m" });
  await commit(0, "secret_plans");
  await publicly(site.id);
  await share(site.id, bob, "viewer");
  const path = `/sites/${site.slug}`;

  const reader = await open(bob, path);
  expect(reader.status).toBe(200);
  expect(reader.html).not.toContain("secret_plans");
  // Nor anything untrue in its place.
  expect(reader.html).not.toContain("stores no data");
  // Being able to open the pages does not show the project.
  expect((await open(eve, path)).status).toBe(404);
  expect((await open(ann, path)).html).toContain("secret_plans");

  await sites.publish(ann, site.id, 1);
  await commit(1, "newer_plans");
  const later = (await open(bob, path)).html;
  expect(later).toContain("secret_plans");
  expect(later).not.toContain("newer_plans");
});

test("a new address leads back to the site's page, not to the old address", async () => {
  const { sites, page: open, send } = await setup();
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

test("a new site says whose it is, where somebody is in several organizations", async () => {
  const { context, newSite, people, page, send, sites } = await setup();
  expect((await page(ann, "/import")).html).not.toContain('name="organization"');
  const other = people.organization("Side Project");
  people.join(ann.userId, other);
  const { html } = await page(ann, "/import");
  for (const choice of ["Acme</option>", "Side Project</option>", 'value="">Only me'])
    expect(html).toContain(choice);

  const { transfer } = context.services;
  const { id } = await newSite();
  const link = await transfer.createDownload(ann, id, { includeData: false });
  const archive = await (await transfer.sendDownload(link.url.split("/").at(-1) ?? "")).blob();
  const add = async (organization: string) => {
    const body = new FormData();
    body.set("archive", new File([archive], "site.tar.gz"));
    body.set("organization", organization);
    const headers = { origin: testConfig.appOrigin };
    const response = await send(ann, "/import", { method: "POST", headers, body });
    const added = /site_\w+/.exec(response.headers.get("location") ?? "")?.[0];
    return added && (await sites.unchecked.find(added));
  };
  expect(await add(other)).toMatchObject({
    organization: other,
    shares: [{ principal: `member:${other}:${ann.userId}`, role: "owner" }],
  });
  expect(await add("")).toMatchObject({ organization: null });
  expect(await add("org_of_others")).toBeUndefined();
});
