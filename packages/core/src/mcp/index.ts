/** The MCP endpoint: `{app}/mcp`. Stateless, one URL for clients of every protocol revision. */
import { type AgentIdentity, traceOf } from "@agent-access/client";
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import packageJson from "../../package.json" with { type: "json" };
import { asAgent } from "../actors.ts";
import type { Context } from "../platform.ts";
import { INSTRUCTIONS } from "./guide.ts";
import type { Call } from "./tool.ts";
import { dataTools } from "./tools/data.ts";
import { fileTools } from "./tools/files.ts";
import { previewTools, registerPreview } from "./tools/preview.ts";
import { siteTools } from "./tools/sites.ts";

export const tools = { ...siteTools, ...fileTools, ...dataTools, ...previewTools };
export type ToolName = keyof typeof tools;

/** The HTTP layer stops larger bodies first; without this the SDK would stop at 4 MB. */
const maxRequestBodySize = 32 * 1024 * 1024;

export async function handleMcp(context: Context, request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== null && !originAllowed(context, origin))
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
  const agent = await context.people.agent(request);
  const refused = agent instanceof Response;
  return withCors(refused ? agent : await serve(context, agent, request), origin);
}

/**
 * The MCP spec wants `Origin` checked against DNS rebinding: a page on a name that has been pointed
 * at this server. Such a page cannot have a valid certificate for that name, so https origins are
 * safe, and tokens are never sent by the browser on its own. Sites hosted here are refused, because
 * agents and strangers write them.
 */
function originAllowed({ config }: Context, origin: string): boolean {
  if (origin === config.appOrigin) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.host.endsWith(`.${config.sitesHost}`)) return false;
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

async function serve(context: Context, by: AgentIdentity, request: Request): Promise<Response> {
  const trace = traceOf(request);
  const session: Call = {
    ...{ context, agent: asAgent(by) },
    record: (done) => context.people.record(by, { ...done, trace }),
  };
  if (!(await isLegacyRequest(request, undefined, { maxRequestBodySize })))
    return createMcpHandler(() => createServer(session), {
      legacy: "reject",
      // Nothing here ever changes the tool list, so there is nothing to subscribe to.
      maxSubscriptions: 0,
      maxRequestBodySize,
    }).fetch(request);

  // The SDK's own fallback for 2025 clients always streams. This is the same with plain JSON.
  if (request.method !== "POST")
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } },
      { status: 405, headers: { Allow: "POST" } },
    );
  const server = createServer(session);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    maxRequestBodySize,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

function createServer(session: Call): McpServer {
  const server = new McpServer(
    { name: "agent-sites", title: "Agent Sites", version: packageJson.version },
    { instructions: INSTRUCTIONS, capabilities: { tools: { listChanged: false } } },
  );
  for (const [name, register] of Object.entries(tools)) register(name, server, session);
  registerPreview(server);
  return server;
}
