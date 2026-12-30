/** The console in a real browser: what its scripts and its security policy let a person do. */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser } from "playwright";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";
import { createPlatform } from "../src/platform.ts";
import { openBrowser } from "./browser.ts";
import { actor, crowd } from "./crowd.ts";
import { agentOf, start } from "./sites-support.ts";
import { testConfig, testPorts } from "./support.ts";

let browser: Browser;
beforeAll(async () => {
  browser = await openBrowser();
});
afterAll(() => browser?.close());

/** The page of a site that Ann just made, as she sees it. */
async function consolePage() {
  const http = createServer(async (incoming, outgoing) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const response = await platform.fetch(
      new Request(`${origin}${incoming.url}`, {
        method: incoming.method ?? "GET",
        headers: incoming.headers as Record<string, string>,
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  }).listen(0, "127.0.0.1");
  await once(http, "listening");
  const sitesHost = `localhost:${(http.address() as AddressInfo).port}`;
  const origin = `http://${sitesHost}`;
  const config = { ...testConfig, appOrigin: origin, sitesHost };
  const {
    people,
    ann: { id },
  } = crowd(config);
  const platform = createPlatform(await testPorts(), config, people);
  const { sites } = platform.services;
  const ann = await actor(people, id);
  const site = await sites.create(ann, { name: "Trip" });
  await sites.commit(ann, site.id, { baseVersion: 0, changes: start, message: "start" });

  const context = await browser.newContext();
  const [name = "", value = ""] = people.signIn(id).split("=");
  await context.addCookies([{ name, value, url: origin }]);
  const page = await context.newPage();
  const blocked: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") blocked.push(message.text());
  });
  onTestFinished(async () => {
    await context.close();
    http.close();
    http.closeAllConnections();
  });
  await page.goto(`${origin}/sites/${site.id}`);
  return { page, sites, site, ann, blocked };
}

test("a person approves a draft for Agent Kit only after a question, and then it can be published", async () => {
  const { page, sites, site, ann, blocked } = await consolePage();
  const publish = () =>
    sites.publish(agentOf(ann, { delegated: true }), site.id, 1, { draft: 1, live: null });
  const label = "Approve this draft for Agent Kit";
  const approve = page.locator("#content").getByRole("button", { name: label });
  const question = page.getByRole("dialog");
  await approve.click();
  await question.getByText(`publish version 1 at ${site.url} once`).waitFor();
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(publish()).rejects.toMatchObject({ code: "conflict" });

  await approve.click();
  await question.getByRole("button", { name: label }).click();
  await page.waitForURL(/done=approved/);
  await publish();
  expect(blocked).toEqual([]);
});

test("the share dialog shows who has access, and gives it to the whole organization", async () => {
  const { page, sites, site, ann, blocked } = await consolePage();
  await page.locator("agent-share").getByRole("button", { name: "Share" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("ann@example.com").first().waitFor();
  expect((await sites.get(ann, site.id)).visibility).toBe("private");
  await dialog.getByLabel("Everyone in Acme").selectOption("Can view");
  await expect.poll(async () => (await sites.get(ann, site.id)).visibility).toBe("organization");
  expect(blocked).toEqual([]);
});
