/** The real services with a fake sign-in, reached through the official MCP client. */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Actor, AgentActor, Scope, Services, UserActor } from "../src/contracts.ts";
import { createData } from "../src/data/index.ts";
import { handleMcp } from "../src/mcp/index.ts";
import type { Context } from "../src/platform.ts";
import type { Config } from "../src/ports.ts";
import { createSites } from "../src/sites/index.ts";
import { createTransfer } from "../src/sites/transfer.ts";
import { createSources } from "../src/sources/index.ts";
import { createWebhooks } from "../src/webhooks/index.ts";
import { testConfig, testPorts } from "./support.ts";

export type Era = "legacy" | "modern";

const person = (name: string): UserActor => ({
  kind: "user",
  userId: `u_${name}`,
  name,
  email: `${name}@example.com`,
  guest: false,
});
export const ann = person("ann");
export const bob = person("bob");

export interface ToolResult {
  text: string;
  isError: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: each test knows the shape it asked for
  data: any;
}

export async function setup(config: Config = testConfig) {
  const ports = await testPorts();
  const agents = new Map<string, AgentActor>();
  const context: Context = { ports, config, access: null, services: {} as Services };
  context.services.auth = {
    currentAgent: async (request: Request) =>
      agents.get(request.headers.get("authorization")?.replace("Bearer ", "") ?? "") ?? null,
    challenge: () =>
      new Response("{}", { status: 401, headers: { "WWW-Authenticate": "Bearer realm=test" } }),
    user: async () => null,
    currentActor: async (actor: Actor) => actor,
  } as unknown as Services["auth"];
  context.services.sites = createSites(context);
  context.services.data = createData(context);
  context.services.sources = createSources(context);
  context.services.webhooks = createWebhooks(context);
  context.services.transfer = createTransfer(context);

  const responses: Response[] = [];
  const mcpUrl = `${config.appOrigin}/mcp`;
  /** One HTTP request to the endpoint, without the client. */
  const send = (init: RequestInit = {}) => handleMcp(context, new Request(mcpUrl, init));

  /** An agent of `user`, connected. */
  async function connect(
    user: UserActor,
    options: { era?: Era; scopes?: Scope[]; name?: string } = {},
  ) {
    const { era = "modern", scopes = ["read", "write", "publish"], name = "Codex" } = options;
    const token = `token-${agents.size}`;
    agents.set(token, {
      ...user,
      kind: "agent",
      clientId: token,
      clientName: name,
      scopes,
      siteIds: null,
    });
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (url, init) => {
          const response = await handleMcp(context, new Request(url, init));
          responses.push(response.clone());
          return response;
        },
      }),
    );
    // Listing first makes the client check every result against the tool's output schema.
    await client.listTools();
    const call = async (tool: string, args: object = {}): Promise<ToolResult> => {
      const result = await client.callTool({ name: tool, arguments: args as never });
      const text = (result.content as { text: string }[]).map((part) => part.text).join("\n");
      return { text, isError: result.isError === true, data: result.structuredContent };
    };
    /** For steps a test takes for granted. */
    const ok = async (tool: string, args: object = {}) => {
      const result = await call(tool, args);
      if (result.isError) throw new Error(result.text);
      return result;
    };
    return { client, call, ok };
  }

  /** What a visitor types into the published page. */
  const visitorWrites = async (siteId: string, collection: string, data: object[]) => {
    const { sites, data: service } = context.services;
    const site = await sites.get(ann, siteId);
    const actor: Actor = { kind: "visitor", visitorId: "v1" };
    const { manifest } = await sites.unchecked.version(
      site.id,
      site.liveVersion ?? site.draftVersion,
    );
    return service.write(
      { siteId: site.id, manifest, actor, membership: null },
      data.map((each) => ({ op: "create" as const, collection, data: { ...each } })),
    );
  };
  return { context, ports, send, connect, responses, visitorWrites };
}
