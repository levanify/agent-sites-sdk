import { env, waitUntil } from "cloudflare:workers";
import {
  ConfigError,
  Control,
  type Env,
  handle,
  migrate,
  peopleLayer,
  platformLayer,
  providerOf,
  readConfig,
  Settings,
  tick,
} from "@agent-sites/core";
import { Cause, ConfigProvider, Console, type Context, Effect, Layer, Scope } from "effect";
import { type Bindings, portsLayer } from "./ports.ts";

export { SiteData } from "./site-data.ts";

/** The database and the buckets are in there too. */
const settings: Env = Object.fromEntries(
  Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
);

/** Everything, from the settings of this Worker. */
const layer = Layer.unwrap(
  Effect.map(readConfig({ production: false }), (config) =>
    platformLayer.pipe(
      Layer.provideMerge(Layer.succeed(Settings, config)),
      Layer.provideMerge(peopleLayer(config, { waitUntil })),
      Layer.provideMerge(portsLayer(env as unknown as Bindings)),
    ),
  ),
).pipe(Layer.provide(ConfigProvider.layer(providerOf(settings))));
/** Nobody tells a Worker that it ends, so this is never closed. */
const scope = Scope.makeUnsafe();
let services: Context.Context<Layer.Success<typeof layer>> | undefined;

/**
 * Once per isolate. A flag and not something shared: a request must not wait on work that belongs
 * to another request, which may be cancelled. Two at once are harmless.
 */
const ready = Effect.gen(function* () {
  if (services) return services;
  const made = yield* Layer.buildWithScope(layer, scope);
  yield* migrate(yield* Effect.provide(Control, made), "control");
  services ??= made;
  return services;
});

export default {
  fetch: (request: Request): Promise<Response> =>
    Effect.runPromise(
      ready.pipe(
        Effect.flatMap((all) => Effect.provide(handle(fromClient(request)), all)),
        Effect.catchCause((cause) => notReady(Cause.squash(cause))),
      ),
    ),
  scheduled: (): Promise<void> =>
    Effect.runPromise(Effect.flatMap(ready, (all) => Effect.provide(tick, all))),
};

const notReady = (error: unknown) => {
  const text =
    error instanceof ConfigError ? `Not set up yet. ${error.message}` : "Something went wrong";
  return Effect.as(Console.error(error), new Response(`${text}\n`, { status: 500 }));
};

/** One address we can vouch for, whatever the client claimed. The Node server does the same. */
function fromClient(incoming: Request): Request {
  const request = new Request(incoming);
  request.headers.set("x-forwarded-for", incoming.headers.get("cf-connecting-ip") ?? "");
  return request;
}
