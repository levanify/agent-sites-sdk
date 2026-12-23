import { createAuth } from "./auth/index.ts";
import type { Services } from "./contracts.ts";
import { createData } from "./data/index.ts";
import { createApp } from "./http/index.ts";
import type { Config, Ports } from "./ports.ts";
import { createSites, purgeTrash } from "./sites/index.ts";
import { createTransfer } from "./sites/transfer.ts";
import { createSources } from "./sources/index.ts";

export interface Platform {
  services: Services;
  /** Every request, for the console and for all sites. Told apart by host name. */
  fetch(request: Request): Promise<Response>;
  /** Call about once a minute. */
  tick(): Promise<void>;
}

/**
 * Services call each other through this shared object, so construction order does not matter: a
 * factory must not use another service until one of its own methods is called.
 */
export interface Context {
  ports: Ports;
  config: Config;
  services: Services;
}

export function createPlatform(ports: Ports, config: Config): Platform {
  const context = { ports, config, services: {} as Services } satisfies Context;
  context.services.auth = createAuth(context);
  context.services.sites = createSites(context);
  context.services.data = createData(context);
  context.services.sources = createSources(context);
  context.services.transfer = createTransfer(context);
  const app = createApp(context);
  return {
    services: context.services,
    fetch: async (request) => app.fetch(request),
    tick: async () => {
      await Promise.all([context.services.sources.runDue(), purgeTrash(context)]);
    },
  };
}
