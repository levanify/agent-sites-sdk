/** The real services with people who are made up, reached through the official MCP client. */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Actor, Scope, UserActor } from "../src/contracts.ts";
import { handleMcp } from "../src/mcp/index.ts";
import { type Context, createPlatform } from "../src/platform.ts";
import type { Config } from "../src/ports.ts";
import { ann, crowd } from "./crowd.ts";
import { testConfig, testPorts } from "./support.ts";

export { acme, ann, bob, member } from "./crowd.ts";

export type Era = "legacy" | "modern";

interface Connect {
  era?: Era;
  scopes?: Scope[];
  name?: string;
  organization?: string | null;
  /** As Agent Kit sends it with each call. */
  trace?: string;
}

export interface ToolResult {
  text: string;
  isError: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: each test knows the shape it asked for
  data: any;
  meta?: { kit?: { items?: unknown[]; unconfirmed?: boolean } } | undefined;
}

export async function setup(config: Config = testConfig) {
  const ports = await testPorts();
  const { people } = crowd(config);
  const { services } = createPlatform(ports, config, people);
  const context: Context = { ports, config, people, services };

  const responses: Response[] = [];
  const mcpUrl = `${config.appOrigin}/mcp`;
  /** One HTTP request to the endpoint, without the client. */
  const send = (init: RequestInit = {}) => handleMcp(context, new Request(mcpUrl, init));

  /** An agent of `user`, connected. */
  async function connect(user: UserActor, options: Connect = {}) {
    const { era = "modern", name = "Codex", trace, ...limits } = options;
    const token = people.allow(user.userId, { name, ...limits });
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: {
          headers: { authorization: `Bearer ${token}`, ...(trace && { "x-kit-trace": trace }) },
        },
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
      const meta = result._meta as ToolResult["meta"];
      return { text, isError: result.isError === true, data: result.structuredContent, meta };
    };
    /** For steps a test takes for granted. */
    const ok = async (tool: string, args: object = {}) => {
      const result = await call(tool, args);
      if (result.isError) throw new Error(result.text);
      return result;
    };
    return { client, call, ok, token };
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
  return { context, people, ports, send, connect, responses, visitorWrites };
}
