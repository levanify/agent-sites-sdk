/** The browser for tests of what people see. CI names its own in CHROMIUM. */
import { type Browser, chromium } from "playwright";

export function openBrowser(): Promise<Browser> {
  const { CHROMIUM } = process.env;
  return chromium.launch(CHROMIUM ? { executablePath: CHROMIUM } : { channel: "chrome" });
}
