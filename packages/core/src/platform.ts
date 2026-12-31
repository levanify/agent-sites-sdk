/** Everything that is the same on every cloud, over what a cloud supplies (`ports.ts`). */
import { Effect, Layer } from "effect";
import { Sources } from "./contracts.ts";
import { dataLayer } from "./data/index.ts";
import { logs } from "./log.ts";
import { peopleLayer } from "./people.ts";
import { sessionsLayer } from "./sessions.ts";
import { SiteAccess } from "./sites/access.ts";
import { sitesLayer } from "./sites/index.ts";
import { transferLayer } from "./sites/transfer.ts";
import { Trash } from "./sites/trash.ts";
import { Versions } from "./sites/versions.ts";
import { sourcesLayer } from "./sources/index.ts";

export { handle } from "./http/index.ts";

/** All services, for `handle` and `tick`. */
export const platformLayer = Layer.mergeAll(sourcesLayer, transferLayer, sessionsLayer).pipe(
  Layer.provideMerge(Layer.merge(sitesLayer, dataLayer)),
  Layer.provideMerge(Trash.layer),
  Layer.provideMerge(Versions.layer),
  Layer.provideMerge(SiteAccess.layer),
  Layer.provideMerge(peopleLayer),
  Layer.provideMerge(logs),
);

/** Once a minute: sources that are due, and sites that have been in the trash for long enough. */
export const tick = Effect.gen(function* () {
  const { runDue } = yield* Sources;
  const { purgeTrash } = yield* Trash;
  yield* Effect.all([runDue(), purgeTrash], { concurrency: "unbounded", discard: true });
}).pipe(Effect.withSpan("tick"));
