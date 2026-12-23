/** The whole Worker on this machine: `wrangler dev` with D1, Durable Objects and R2 kept in a folder. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const port = process.env.PORT || "8787";
const folder = resolve(
  process.env.DATA_DIR || fileURLToPath(new URL(".wrangler", import.meta.url)),
);
const origin = `http://localhost:${port}`;

// Made once and kept, so sessions and stored secrets survive a restart.
const keys = join(folder, "dev.vars");
mkdirSync(folder, { recursive: true });
if (!existsSync(keys))
  writeFileSync(
    keys,
    `MASTER_KEY="${randomBytes(32).toString("base64")}"\nOWNER_KEY="${randomBytes(24).toString("hex")}"\n`,
    { mode: 0o600 },
  );
const ownerKey = /^OWNER_KEY="?([^"\n]+)/m.exec(readFileSync(keys, "utf8"))?.[1];

const wrangler = spawn(
  "wrangler",
  [
    ...["dev", "--local", "--port", port, "--persist-to", join(folder, "state")],
    ...[
      "--env-file",
      keys,
      "--var",
      `APP_ORIGIN:${origin}`,
      "--var",
      `SITES_HOST:localhost:${port}`,
    ],
    // Otherwise every request would seem to be for the first route in wrangler.jsonc.
    "--infer-origin-from-routes=false",
    ...["--show-interactive-dev-session=false", "--log-level", process.env.LOG_LEVEL || "log"],
  ],
  { stdio: "inherit", cwd: fileURLToPath(new URL(".", import.meta.url)) },
);
wrangler.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => wrangler.kill(signal));

console.log(`\nSign in at ${origin}/signin with the owner key:\n  ${ownerKey}\n`);

// Cron triggers do not fire locally.
setInterval(() => fetch(`${origin}/cdn-cgi/local/scheduled`).catch(() => {}), 60_000);
