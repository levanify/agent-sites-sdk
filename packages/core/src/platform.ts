import { type Access, connectAccess } from "@agent-access/client";
import { createAccessAuth } from "./auth/access.ts";
import { createAuth } from "./auth/index.ts";
import type { Services } from "./contracts.ts";
import { createData } from "./data/index.ts";
import { createApp } from "./http/index.ts";
import type { Config, Ports } from "./ports.ts";
import { createSites, purgeTrash } from "./sites/index.ts";
import { createTransfer } from "./sites/transfer.ts";
import { createSnapshots } from "./snapshots/index.ts";
import { createSources } from "./sources/index.ts";
import { createWebhooks } from "./webhooks/index.ts";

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
  /** Null when this server has its own accounts. */
  access: Access | null;
  services: Services;
}

export function createPlatform(ports: Ports, config: Config): Platform {
  const access = config.access
    ? connectAccess(config.access, { now: () => ports.now().getTime() })
    : null;
  const context: Context = { ports, config, access, services: {} as Services };
  const { auth, accounts } = access
    ? { auth: createAccessAuth(context, access), accounts: null }
    : createAuth(context);
  context.services.auth = auth;
  context.services.accounts = accounts;
  context.services.sites = createSites(context);
  context.services.data = createData(context);
  context.services.sources = createSources(context);
  context.services.webhooks = createWebhooks(context);
  context.services.snapshots = createSnapshots(context);
  context.services.transfer = createTransfer(context);
  const app = createApp(context);
  return {
    services: context.services,
    fetch: async (request) => app.fetch(request),
    tick: async () => {
      const { sources, webhooks, snapshots } = context.services;
      await Promise.all([
        sources.runDue(),
        webhooks.sendDue(),
        snapshots.takeDue(),
        purgeTrash(context),
      ]);
    },
  };
}
