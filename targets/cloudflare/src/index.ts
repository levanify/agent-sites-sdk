import { env } from "cloudflare:workers";
import {
  ConfigError,
  connectPeople,
  createPlatform,
  type Env,
  migrate,
  readConfig,
} from "@agent-sites/core";
import { answered } from "./people.ts";
import { type Bindings, createPorts } from "./ports.ts";

export { SiteData } from "./site-data.ts";

const ports = createPorts(env as unknown as Bindings);
let platform: ReturnType<typeof createPlatform> | undefined;

/**
 * Once per isolate. A flag and not a shared promise: a request must not wait on work that belongs
 * to another request, which may be cancelled. Two at once are harmless.
 */
async function ready() {
  if (platform) return platform;
  const settings = env as unknown as Env;
  const config = readConfig(settings, { production: false });
  const people = answered(connectPeople(settings, config));
  await migrate(ports.control, "control");
  platform ??= createPlatform(ports, config, people);
  return platform;
}

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      return await (await ready()).fetch(fromClient(request));
    } catch (error) {
      console.error(error);
      const text =
        error instanceof ConfigError ? `Not set up yet. ${error.message}` : "Something went wrong";
      return new Response(`${text}\n`, { status: 500 });
    }
  },
  async scheduled() {
    await (await ready()).tick();
  },
};

/** One address we can vouch for, whatever the client claimed. The Node server does the same. */
function fromClient(incoming: Request): Request {
  const request = new Request(incoming);
  request.headers.set("x-forwarded-for", incoming.headers.get("cf-connecting-ip") ?? "");
  return request;
}
