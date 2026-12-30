/** Builds the CLI once, before tests in several files run it. */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export default function setup(): void {
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  execFileSync(process.execPath, ["build.ts"], { cwd, stdio: "inherit" });
}
