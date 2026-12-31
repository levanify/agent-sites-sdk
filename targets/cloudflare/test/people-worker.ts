/** Asks who somebody is, in workerd, for `people.test.ts`. */
import { env, waitUntil } from "cloudflare:workers";
import { People } from "@agent-access/client/effect";
import { type Env, peopleLayer, providerOf } from "@agent-sites/core";
import { ConfigProvider, Effect, Layer, Scope } from "effect";

const layer = peopleLayer({ appOrigin: "http://localhost" }, { waitUntil }).pipe(
  Layer.provide(ConfigProvider.layer(providerOf(env as unknown as Env))),
);
const people = Effect.runSync(
  Effect.provide(People, Effect.runSync(Layer.buildWithScope(layer, Scope.makeUnsafe()))),
);

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const asking = Effect.runPromise(people.identity(searchParams.get("person") ?? ""));
    // As when somebody closes the page while it loads.
    if (pathname === "/gone") return new Response();
    return Response.json(await asking);
  },
};
