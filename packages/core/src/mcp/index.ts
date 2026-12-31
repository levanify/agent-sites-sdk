/** The MCP endpoint: `{app}/mcp`. Stateless, one URL for clients of every protocol revision. */
import { traceOf } from "@agent-access/client/effect";
import { answerMcp, type Entered, product } from "@agent-kit/product/effect";
import { Context, Effect } from "effect";
import packageJson from "../../package.json" with { type: "json" };
import { attempt } from "../library.ts";
import { type Config, Settings } from "../ports.ts";
import { asAgent, People } from "../who.ts";
import { INSTRUCTIONS } from "./guide.ts";
import { Agent, dress, outcomeOf, refusals } from "./tool.ts";
import { dataTools } from "./tools/data.ts";
import { fileTools } from "./tools/files.ts";
import { linkTools } from "./tools/links.ts";
import { earlierPreviews, panel, previewTools } from "./tools/preview.ts";
import { siteTools } from "./tools/sites.ts";

export { outcomeOf } from "./tool.ts";

export const tools = { ...siteTools, ...linkTools, ...fileTools, ...dataTools, ...previewTools };
export type ToolName = keyof typeof tools;

export const sites = product({
  name: "agent-sites",
  title: "Agent Sites",
  version: packageJson.version,
  instructions: INSTRUCTIONS,
  // Nothing here ever changes the tool list.
  capabilities: { tools: { listChanged: false }, resources: { listChanged: true } },
  actions: Object.values(tools),
  panel,
  resources: earlierPreviews,
  tool: dress,
  // Everybody sees every tool, and one that lacks a permission says which.
  offers: () => true,
  allows: () => true,
  refusals,
  outcomeOf,
});

export const handleMcp = Effect.fn("mcp")(function* (request: Request) {
  const origin = request.headers.get("origin");
  if (origin !== null && !originAllowed(yield* Settings, origin))
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Origin not allowed" } },
      { status: 403 },
    );
  if (request.method === "OPTIONS")
    return withCors(
      new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers":
            request.headers.get("access-control-request-headers") ?? "authorization, content-type",
          "Access-Control-Max-Age": "7200",
        },
      }),
      origin,
    );
  // Agent Access has an answer of its own for whoever may not come in.
  const answer = yield* Effect.catchIf(
    serve(request),
    (error) => "response" in error,
    ({ response }) => Effect.succeed(response),
  );
  return withCors(answer, origin);
});

/** Half a message, from a client that left or that sends too much, is answered as no message at all. */
const messageOf = (request: Request) =>
  Effect.catchTag(
    attempt(() => request.text()),
    "LibraryFailed",
    () => Effect.succeed(""),
  );

const serve = Effect.fnUntraced(function* (request: Request) {
  const people = yield* People;
  const by = yield* people.agent(request);
  const entered: Entered<Agent> = {
    scopes: by.scopes,
    services: Context.make(Agent, asAgent(by)),
    record: (done) => people.record(by, done),
  };
  const asked = { product: sites, entered, trace: traceOf(request) };
  return yield* answerMcp(asked, request, messageOf(request));
});

/**
 * The MCP spec wants `Origin` checked against DNS rebinding: a page on a name that has been pointed
 * at this server. Such a page cannot have a valid certificate for that name, so https origins are
 * safe, and tokens are never sent by the browser on its own. Sites hosted here are refused, because
 * agents and strangers write them.
 */
function originAllowed(
  { appOrigin, sitesHost }: Pick<Config, "appOrigin" | "sitesHost">,
  origin: string,
): boolean {
  if (origin === appOrigin) return true;
  const url = URL.parse(origin);
  if (!url || url.host.endsWith(`.${sitesHost}`)) return false;
  return url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** No `Allow-Credentials`: a browser client must hold its own token. */
function withCors(response: Response, origin: string | null): Response {
  if (origin === null) return response;
  const result = new Response(response.body, response);
  result.headers.set("Access-Control-Allow-Origin", origin);
  result.headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  result.headers.append("Vary", "Origin");
  return result;
}
