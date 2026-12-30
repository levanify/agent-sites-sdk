/**
 * Look at the console with made-up data:
 *
 *   targets/node/node_modules/.bin/tsx packages/core/test/console-preview.ts
 *
 * Set the cookie `scenario` to `empty`, `member`, `me` or `signed-out` to see those. Give a folder as the
 * argument to save screenshots there instead of serving.
 */
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import { handleConsole } from "../src/console/index.tsx";
import { fixture, type Scenario } from "./console-fixture.ts";

const server = createServer(async (incoming, outgoing) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const scenario = /scenario=([a-z-]+)/.exec(incoming.headers.cookie ?? "")?.[1] as Scenario;
  const request = new Request(origin + incoming.url, {
    method: incoming.method ?? "GET",
    headers: incoming.headers as Record<string, string>,
    ...(incoming.method === "POST" && { body: Buffer.concat(chunks) }),
  });
  const response = await handleConsole(fixture(scenario, origin).context, request);
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(await response.text());
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://localhost:${(server.address() as AddressInfo).port}`;

const SHOTS: [name: string, path: string, scenario: Scenario, open?: string][] = [
  ["sites", "/", "full"],
  ["empty", "/", "empty", "Claude Code"],
  ["site", "/sites/site_trip?done=refresh-failed", "full"],
  ["site-draft", "/sites/site_rota", "full"],
  ["site-viewer", "/sites/site_viewer", "full"],
  ["data", "/sites/site_trip/data/stops", "full"],
  ["connect", "/connect", "full", "ChatGPT"],
  ["connect-key", "/connect", "me", "Codex"],
  ["site-alone", "/sites/site_trip", "me"],
  ["reports", "/reports", "full"],
  ["trash", "/trash", "full"],
  ["import", "/import", "full"],
  ["door", "/", "signed-out"],
  ["error", "/sites/nothing", "full"],
];

async function takeScreenshots(folder: string) {
  await mkdir(folder, { recursive: true });
  const browser = await chromium.launch({
    ...(process.env.CHROMIUM && { executablePath: process.env.CHROMIUM }),
  });
  const problems: string[] = [];
  for (const width of [360, 390, 1280])
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, colorScheme });
      const page = await context.newPage();
      page.on("console", (message) => {
        // Chrome reports the status of our own error page as an error.
        if (message.type() === "error" && !message.text().includes("404"))
          problems.push(message.text());
      });
      for (const [name, path, scenario, open] of SHOTS) {
        await context.addCookies([{ name: "scenario", value: scenario, url: origin }]);
        await page.goto(origin + path);
        if (open) await page.locator("summary", { hasText: open }).first().click();
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (wide > 0) problems.push(`${name} is ${wide}px too wide at ${width}`);
        // 360 is only measured.
        if (width !== 360)
          await page.screenshot({
            path: `${folder}/${name}-${width}-${colorScheme}.png`,
            fullPage: true,
          });
      }
      await context.close();
    }
  await browser.close();
  console.log(problems.length ? problems.join("\n") : "No page is too wide, no browser errors.");
}

const folder = process.argv[2];
if (folder) {
  await takeScreenshots(folder);
  server.close();
} else console.log(origin);
