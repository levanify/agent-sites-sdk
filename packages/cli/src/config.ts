/** Which server to talk to, and the key for it. A key is only ever used with its own server. */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Result } from "effect";
import { ifThere, onDisk } from "./disk.ts";
import { type CliError, failed, failure, usage } from "./errors.ts";
import { isObject, parseObject } from "./json.ts";
import { signIn } from "./settings.ts";

interface Config {
  /** Used when nothing else names a server: the last one signed in to. */
  current?: string;
  /** Origin -> API key. */
  keys: Record<string, string>;
}

const configPath = () => join(homedir(), ".config", "agent-sites", "config.json");

/** The app's origin, from an address as a person would type or paste it. */
export function serverOrigin(input: string): Result.Result<string, CliError> {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(input);
  const text = /^https?:\/\//.test(input) ? input : `${local ? "http" : "https"}://${input}`;
  const url = URL.canParse(text) ? new URL(text) : null;
  const isLocal = url !== null && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol === "http:" && !isLocal))
    return Result.fail(
      usage(
        `"${input}" cannot be used. Give the server's address, for example https://sites.example.com (http works for localhost only).`,
      ),
    );
  return Result.succeed(url.origin);
}

const readConfig = Effect.fn("readConfig")(function* () {
  const text = yield* ifThere(() => readFile(configPath(), "utf8"));
  if (text === null) return { keys: {} };
  const { current, keys = {} } = parseObject(text) ?? { keys: null };
  if (
    !isObject(keys) ||
    !Object.values(keys).every((key) => typeof key === "string") ||
    !["string", "undefined"].includes(typeof current)
  )
    return yield* failed(`${configPath()} is damaged. Delete it and sign in again.`);
  return { current, keys } as Config;
});

export const saveKey = Effect.fn("saveKey")(function* (origin: string, key: string) {
  const { keys } = yield* readConfig();
  const path = configPath();
  yield* onDisk(() => mkdir(dirname(path), { recursive: true, mode: 0o700 }));
  // Written beside it and renamed, so the key is never in a file others can read.
  const temporary = `${path}.${process.pid}`;
  const config: Config = { current: origin, keys: { ...keys, [origin]: key } };
  const text = `${JSON.stringify(config, null, 2)}\n`;
  yield* onDisk(() => writeFile(temporary, text, { mode: 0o600 }));
  yield* onDisk(() => chmod(temporary, 0o600));
  yield* onDisk(() => rename(temporary, path));
  return path;
});

/** `wanted` is from --server or from the folder's own record. */
export const findServer = Effect.fn("findServer")(function* (wanted?: string) {
  const fromEnv = yield* Effect.catchTag(signIn, "ConfigError", (error) => Effect.die(error));
  if (fromEnv.key && !fromEnv.url)
    return yield* usage("AGENT_SITES_KEY is set without AGENT_SITES_URL. Set both.");
  const config: Config = yield* readConfig();
  const named = fromEnv.url && (yield* Effect.fromResult(serverOrigin(fromEnv.url)));
  const origin = wanted ? yield* Effect.fromResult(serverOrigin(wanted)) : named || config.current;
  if (!origin)
    return yield* failure(
      "signed_out",
      "No server yet. Sign in with: agent-sites login https://your-server",
    );
  const key = origin === named && fromEnv.key ? fromEnv.key : config.keys[origin];
  if (!key)
    return yield* failure(
      "signed_out",
      `No API key for ${origin}. Make one at ${origin}/connect, then run: agent-sites login ${origin}`,
    );
  return { origin, key };
});
