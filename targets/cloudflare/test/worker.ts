/** Puts this target's real ports, running in workerd, behind HTTP for `conformance.test.ts`. */
import { env } from "cloudflare:workers";
import {
  Blobs,
  Control,
  SiteData as Documents,
  GuardFailed,
  type Statement,
} from "@agent-sites/core";
import type { D1Database } from "@cloudflare/workers-types";
import { Cause, Effect, Exit } from "effect";
import { d1Sql } from "../src/d1.ts";
import { type Bindings, portsLayer } from "../src/ports.ts";

export { SiteData } from "../src/site-data.ts";

const bindings = env as unknown as Bindings & { EMPTY_DB: D1Database };

const answer = Effect.fnUntraced(function* (request: Request) {
  const { pathname, searchParams } = new URL(request.url);
  const name = searchParams.get("name") ?? "";
  if (pathname === "/blob") {
    const blobs = yield* Blobs;
    if (request.method === "PUT") {
      const bytes = yield* Effect.promise(() => request.arrayBuffer());
      yield* blobs.put(name, new Uint8Array(bytes));
    }
    if (request.method === "DELETE")
      yield* blobs.delete((yield* Effect.promise(() => request.json())) as string[]);
    const bytes = request.method === "GET" ? yield* blobs.get(name) : new Uint8Array();
    return new Response(bytes as BodyInit | null, { status: bytes ? 200 : 404 });
  }
  const db =
    pathname === "/control"
      ? yield* Control
      : pathname === "/empty"
        ? d1Sql(bindings.EMPTY_DB)
        : (yield* Documents).of(name);
  const statements = yield* Effect.promise(() => request.json());
  return Response.json(yield* db.batch(statements as Statement[]));
});

export default {
  async fetch(request: Request): Promise<Response> {
    const exit = await Effect.runPromiseExit(Effect.provide(answer(request), portsLayer(bindings)));
    if (Exit.isSuccess(exit)) return exit.value;
    const error = Cause.squash(exit.cause);
    return new Response((error as Error).message, {
      status: error instanceof GuardFailed ? 409 : 500,
    });
  },
};
