/** Which server to talk to, and the key for it. A key is only ever used with its own server. */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliError, UsageError } from "./errors.ts";
import { isObject, parseObject } from "./json.ts";

interface Config {
  /** Used when nothing else names a server: the last one signed in to. */
  current?: string;
  /** Origin -> API key. */
  keys: Record<string, string>;
}

const configPath = () => join(homedir(), ".config", "agent-sites", "config.json");

/** The app's origin, from an address as a person would type or paste it. */
export function serverOrigin(input: string): string {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(input);
  const text = /^https?:\/\//.test(input) ? input : `${local ? "http" : "https"}://${input}`;
  const url = URL.canParse(text) ? new URL(text) : null;
  const isLocal = url !== null && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol === "http:" && !isLocal))
    throw new UsageError(
      `"${input}" cannot be used. Give the server's address, for example https://sites.example.com (http works for localhost only).`,
    );
  return url.origin;
}

async function readConfig(): Promise<Config> {
  let text: string;
  try {
    text = await readFile(configPath(), "utf8");
  } catch {
    return { keys: {} };
  }
  const { current, keys = {} } = parseObject(text) ?? { keys: null };
  if (
    !isObject(keys) ||
    !Object.values(keys).every((key) => typeof key === "string") ||
    !["string", "undefined"].includes(typeof current)
  )
    throw new CliError("failed", `${configPath()} is damaged. Delete it and sign in again.`);
  return { current, keys } as Config;
}

export async function saveKey(origin: string, key: string): Promise<string> {
  const { keys } = await readConfig();
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Written beside it and renamed, so the key is never in a file others can read.
  const temporary = `${path}.${process.pid}`;
  const config: Config = { current: origin, keys: { ...keys, [origin]: key } };
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
  return path;
}

/** `wanted` is from --server or from the folder's own record. */
export async function findServer(wanted?: string): Promise<{ origin: string; key: string }> {
  const { AGENT_SITES_URL, AGENT_SITES_KEY } = process.env;
  if (AGENT_SITES_KEY && !AGENT_SITES_URL)
    throw new UsageError("AGENT_SITES_KEY is set without AGENT_SITES_URL. Set both.");
  const config = await readConfig();
  const fromEnv = AGENT_SITES_URL && serverOrigin(AGENT_SITES_URL);
  const origin = wanted ? serverOrigin(wanted) : fromEnv || config.current;
  if (!origin)
    throw new CliError(
      "signed_out",
      "No server yet. Sign in with: agent-sites login https://your-server",
    );
  const key = origin === fromEnv && AGENT_SITES_KEY ? AGENT_SITES_KEY : config.keys[origin];
  if (!key)
    throw new CliError(
      "signed_out",
      `No API key for ${origin}. Make one at ${origin}/connect, then run: agent-sites login ${origin}`,
    );
  return { origin, key };
}
