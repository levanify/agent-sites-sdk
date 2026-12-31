/** All services of this package, over what a cloud supplies. */
import { Layer } from "effect";
import { dataLayer } from "./data/index.ts";
import { sessionsLayer } from "./sessions.ts";
import { SiteAccess } from "./sites/access.ts";
import { sitesLayer } from "./sites/index.ts";
import { transferLayer } from "./sites/transfer.ts";
import { Trash } from "./sites/trash.ts";
import { Versions } from "./sites/versions.ts";
import { sourcesLayer } from "./sources/index.ts";

export const servicesLayer = Layer.mergeAll(sourcesLayer, transferLayer, sessionsLayer).pipe(
  Layer.provideMerge(Layer.merge(sitesLayer, dataLayer)),
  Layer.provideMerge(Trash.layer),
  Layer.provideMerge(Versions.layer),
  Layer.provideMerge(SiteAccess.layer),
);
