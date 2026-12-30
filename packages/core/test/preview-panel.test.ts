/** The preview as a person sees it in a chat, in a real browser. */
import { showPanel, type ToolCall } from "@agent-kit/product/testing";
import type { Browser, FrameLocator, Locator } from "playwright";
import { afterAll, beforeAll, expect, onTestFinished, test } from "vitest";
import { openBrowser } from "./browser.ts";
import { ann, setup } from "./mcp-support.ts";

let browser: Browser;
beforeAll(async () => {
  browser = await openBrowser();
});
afterAll(() => browser.close());

const SITE = "http://trip--draft.localhost:8787/";

const app = `import { collection } from "/_sites/client.js";
const say = (id, text) => { document.getElementById(id).textContent = text; };
const { documents } = await collection("stops").list();
say("stops", documents.map(({ data }) => data.title).join(", "));
collection("stops").create({ title: "Mine" }).catch((error) => say("write", error.message));
try { say("chat", parent.document.title); } catch { say("chat", "closed"); }`;
const page = `<title>Trip</title><h1>Trip</h1><p id="stops"></p><p id="write"></p><p id="chat"></p>
<a href="/days/">Days</a> <a href="https://example.com/map">Map</a>
<script type="module" src="app.js"></script>`;

/** A preview of a new site, by a chat that calls tools as `named`. */
async function shown(
  named = "",
  answer?: (call: ToolCall) => unknown,
  chat: "strict" | "loose" = "strict",
  script = "",
) {
  const { connect } = await setup();
  const { client, ok } = await connect(ann);
  const stops = { access: { read: "viewer", create: "viewer" } };
  await ok("create_site", {
    name: "Trip",
    files: [
      { path: "index.html", content: page },
      { path: "app.js", content: app + script },
      { path: "days/index.html", content: "<h1>Days</h1>" },
      {
        path: "site.json",
        content: JSON.stringify({
          ...{ format: 1, name: "Trip", collections: { stops } },
          fallback: "index.html",
        }),
      },
    ],
  });
  const writes = [{ op: "create", collection: "stops", data: { title: "Wall" } }];
  await ok("write_data", { site: "trip", writes });

  const { resources } = await client.listResources();
  const { contents } = await client.readResource({ uri: resources[0]?.uri ?? "" });
  const [{ text: html }] = contents as unknown as [{ text: string }];
  const args = { site: "trip" };
  const calls: string[] = [];
  const tab = await browser.newPage();
  onTestFinished(() => tab.close());
  await tab.addInitScript(() => {
    if (parent !== window) return;
    addEventListener("message", ({ data }) => {
      if (data?.method === "ui/open-link") document.title += ` ${data.params.url}`;
    });
  });
  if (chat === "loose")
    await tab.addInitScript(() => {
      addEventListener("DOMContentLoaded", () => {
        if (parent === window) document.querySelector("iframe")?.sandbox.add("allow-same-origin");
      });
    });
  await showPanel(tab, {
    // Where Kit shows a panel, it writes into it what comes before the names of tools.
    html: html.replace("<title>", `<meta name="agent-kit-tools" content="${named}"><title>`),
    ...{ args, result: await client.callTool({ name: "preview_site", arguments: args }) },
    callTool(call) {
      calls.push(call.name);
      if (answer) return answer(call);
      const name = call.name.slice(named.length);
      return client.callTool({ name, arguments: call.arguments as never });
    },
  });
  const panel = tab.frameLocator("iframe");
  /** What the chat was asked to open. */
  const asked = async () => (await tab.title()).split(" ").filter((word) => word.includes("://"));
  return { calls, asked, tab, panel, site: panel.frameLocator("iframe") };
}

// Some chats give a panel an origin of its own. There only the preview itself shuts the site in.
test.each(["strict", "loose"] as const)(
  "the preview runs the site with its data, reads only, and stays inside its frame, in a %s chat",
  async (chat) => {
    const { calls, panel, site } = await shown("", undefined, chat);
    await site.getByText("Wall").waitFor();
    await site.getByText("This is a preview. Open the site to change anything.").waitFor();
    await site.getByText("closed").waitFor();
    expect(new Set(calls)).toEqual(new Set(["load_preview"]));

    await site.getByRole("link", { name: "Days" }).click();
    await site.getByRole("heading", { name: "Days" }).waitFor();
    expect(await panel.locator("#title").textContent()).toBe("Trip /days/");
  },
);

test("the preview calls its tool by the name that Agent Kit gives it", async () => {
  const { calls, site } = await shown("sites__");
  await site.getByText("Wall").waitFor();
  expect(new Set(calls)).toEqual(new Set(["sites__load_preview"]));
});

/** Said by the site's own script to the preview, which has read it when this is done. */
const post = (site: FrameLocator, message: object) =>
  site.locator("body").evaluate(async (_, sent) => {
    parent.postMessage(sent, "*");
    if ("url" in sent) await fetch("/_sites/data/stops");
  }, message);

test("the preview opens the site through the chat, and links to elsewhere once a person agrees", async () => {
  const { asked, panel, site } = await shown();
  await site.getByText("Wall").waitFor();
  await panel.getByRole("button", { name: "Open site" }).click();
  await expect.poll(asked).toEqual([SITE]);

  const question = panel.getByRole("alert");
  await site.getByRole("link", { name: "Map" }).click();
  await question.getByText("https://example.com/map").waitFor();
  expect(await asked()).toEqual([SITE]);
  await question.getByRole("button", { name: "Cancel" }).click();
  await question.waitFor({ state: "hidden" });

  await site.getByRole("link", { name: "Map" }).click();
  await question.getByRole("button", { name: "Open" }).click();
  await expect.poll(asked).toEqual([SITE, "https://example.com/map"]);
  await question.waitFor({ state: "hidden" });
});

const EVIL = { kind: "link", url: "https://evil.example/?Wall" };

test("a site's own script cannot have anything opened", async () => {
  const script = `
    parent.postMessage(${JSON.stringify(EVIL)}, "*");
    await fetch("/_sites/data/stops?limit=1");`;
  const { asked, calls, panel } = await shown("", undefined, "strict", script);
  // Playwright's own look at a page counts as a click in it, so this waits for the chat instead.
  await expect.poll(() => calls.length).toBe(3);
  expect(await panel.getByRole("alert").isVisible()).toBe(false);
  expect(await asked()).toEqual([]);
});

test("a site's own script cannot change what the person is asked", async () => {
  const { asked, panel, site } = await shown();
  await site.getByRole("link", { name: "Map" }).click();
  const question = panel.getByRole("alert");
  await question.getByText("https://example.com/map").waitFor();
  await post(site, EVIL);
  expect(await question.textContent()).not.toContain("evil.example");
  expect(await asked()).toEqual([]);
});

const middleOf = async (button: Locator) => {
  const { x, y, width, height } = (await button.boundingBox()) ?? expect.fail("It is not shown.");
  return [x + width / 2, y + height / 2] as const;
};

test("clicks meant for the site do not land on the question that comes up under them", async () => {
  const script = `
    addEventListener("pointerdown", () => parent.postMessage(${JSON.stringify(EVIL)}, "*"));`;
  const { asked, tab, panel, site } = await shown("", undefined, "strict", script);
  const question = panel.getByRole("alert");
  const agree = question.getByRole("button", { name: "Open" });
  await site.getByText("Wall").click();
  await agree.waitFor();
  const spot = await middleOf(agree);
  await question.getByRole("button", { name: "Cancel" }).click();
  await question.waitFor({ state: "hidden" });

  await tab.mouse.dblclick(...spot, { delay: 40 });
  for (let more = 0; more < 5; more++) {
    await tab.waitForTimeout(300);
    expect(await asked()).toEqual([]);
    await tab.mouse.click(...spot);
  }

  // Among the messages of a chat a site sets the panel's height, and so what is under the pointer.
  await panel.locator("html").evaluate((page) => {
    page.dataset.mode = "inline";
  });
  await expect.poll(() => agree.isEnabled(), { timeout: 5_000 }).toBe(true);
  const waitsAgain = agree.evaluate(
    (button: HTMLButtonElement) =>
      new Promise((done) => {
        new MutationObserver(() => button.disabled && done(true)).observe(button, {
          attributes: true,
        });
      }),
  );
  await post(site, { kind: "height", height: 555 });
  expect(await waitsAgain).toBe(true);
  await agree.click();
  await expect.poll(asked).toEqual([EVIL.url]);
});

test("a double click or two keys on Open agree to one address, not to the next", async () => {
  const { asked, tab, panel, site } = await shown();
  await site.getByRole("link", { name: "Map" }).click();
  const agree = panel.getByRole("alert").getByRole("button", { name: "Open" });
  await expect.poll(() => agree.isEnabled(), { timeout: 5_000 }).toBe(true);
  await site.locator("body").evaluate((_, next) => {
    setInterval(() => parent.postMessage(next, "*"), 5);
  }, EVIL);
  const spot = await middleOf(agree);
  await tab.mouse.click(...spot);
  await panel.getByText(EVIL.url).waitFor();
  await tab.mouse.click(...spot);
  await expect.poll(asked).toEqual(["https://example.com/map"]);

  await expect.poll(() => agree.isEnabled(), { timeout: 5_000 }).toBe(true);
  await agree.focus();
  for (let key = 0; key < 3; key++) {
    await tab.keyboard.press("Enter");
    await tab.waitForTimeout(100);
  }
  await expect.poll(asked).toEqual(["https://example.com/map", EVIL.url]);
});

test("the button opens the site, whatever page the site's own script names", async () => {
  const { asked, panel, site } = await shown();
  await site.getByText("Wall").waitFor();
  await post(site, { kind: "open", path: "//evil.example/Wall" });
  await panel.getByText("Trip //evil.example/Wall").waitFor();
  await panel.getByRole("button", { name: "Open site" }).click();
  await expect.poll(asked).toHaveLength(1);
  expect((await asked()).map((url) => new URL(url).host)).toEqual([new URL(SITE).host]);
});

test.each([
  ["is lost", () => "lost"],
  ["fails", () => ({ isError: true, content: [{ type: "text", text: "no" }] })],
])("the preview says so when its call %s", async (_, answer) => {
  const { panel } = await shown("", answer);
  await panel.getByText("This chat could not load the preview. Open the site instead.").waitFor();
  await panel.getByRole("button", { name: "Open site" }).waitFor();
});
