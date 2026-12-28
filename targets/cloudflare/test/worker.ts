/** Puts this target's real ports, running in workerd, behind HTTP for `conformance.test.ts`. */
import { env } from "cloudflare:workers";
import { GuardFailed, type Statement } from "@agent-sites/core";
import type { D1Database } from "@cloudflare/workers-types";
import { d1Sql } from "../src/d1.ts";
import { type Bindings, createPorts } from "../src/ports.ts";

export { SiteData } from "../src/site-data.ts";

const bindings = env as unknown as Bindings & { EMPTY_DB: D1Database };
const { control, siteData, nextChange, blobs } = createPorts(bindings);

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const name = searchParams.get("name") ?? "";
    if (pathname === "/blob") {
      if (request.method === "PUT")
        await blobs.put(name, new Uint8Array(await request.arrayBuffer()));
      if (request.method === "DELETE") await blobs.delete((await request.json()) as string[]);
      const bytes = request.method === "GET" ? await blobs.get(name) : new Uint8Array();
      return new Response(bytes as BodyInit | null, { status: bytes ? 200 : 404 });
    }
    if (pathname === "/wait")
      return Response.json(await nextChange(name, Number(searchParams.get("ms"))));
    const db = { "/control": control, "/empty": d1Sql(bindings.EMPTY_DB) }[pathname];
    try {
      return Response.json(
        await (db ?? siteData(name)).batch((await request.json()) as Statement[]),
      );
    } catch (error) {
      const guard = error instanceof GuardFailed;
      return new Response((error as Error).message, { status: guard ? 409 : 500 });
    }
  },
};
