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

mkdirSync(folder, { recursive: true });
const write = (file, text) => writeFileSync(join(folder, file), text, { mode: 0o600 });
// Made once and kept, so sessions and stored secrets survive a restart.
if (!existsSync(join(folder, "keys.json")))
  write(
    "keys.json",
    JSON.stringify({
      MASTER_KEY: randomBytes(32).toString("base64"),
      OWNER_KEY: randomBytes(24).toString("hex"),
    }),
  );
const { OWNER_KEY, ...keys } = JSON.parse(readFileSync(join(folder, "keys.json"), "utf8"));
// What this command was started with says who the people are, or else it is one person with the key.
const people = Object.entries(process.env).filter(([name]) =>
  /^(AGENT_ACCESS|HOST_APP)_(URL|ID|SECRET)$/.test(name),
);
const vars = { ...keys, ...(people.length ? Object.fromEntries(people) : { OWNER_KEY }) };
write(
  "dev.vars",
  Object.entries(vars)
    .map(([name, value]) => `${name}="${value}"\n`)
    .join(""),
);

const wrangler = spawn(
  "wrangler",
  [
    ...["dev", "--local", "--port", port, "--persist-to", join(folder, "state")],
    ...[
      "--env-file",
      join(folder, "dev.vars"),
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

if (!people.length) console.log(`\nSign in at ${origin} with the owner key:\n  ${OWNER_KEY}\n`);

// Cron triggers do not fire locally.
setInterval(() => fetch(`${origin}/cdn-cgi/local/scheduled`).catch(() => {}), 60_000);
