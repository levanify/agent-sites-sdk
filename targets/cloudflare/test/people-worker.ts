/** Asks who somebody is, in workerd, for `people.test.ts`. */
import { env } from "cloudflare:workers";
import { connectPeople, type Env } from "@agent-sites/core";
import { answered } from "../src/people.ts";

const config = { appOrigin: "http://localhost", sitesHost: "localhost", masterKey: "" };
const people = answered(connectPeople(env as unknown as Env, config));

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const asking = people.identity(searchParams.get("person") ?? "");
    // As when somebody closes the page while it loads.
    if (pathname === "/gone") return new Response();
    return Response.json(await asking);
  },
};
