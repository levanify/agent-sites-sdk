import type { Done } from "@agent-access/client";
import type { KitItem, KitTool } from "@agent-kit/product";
import type { McpServer } from "@modelcontextprotocol/server";
import { Effect } from "effect";
import { z } from "zod";
import { requireScope } from "../actors.ts";
import type { AgentActor, DataContext, Role, Scope, SiteWithRole, Version } from "../contracts.ts";
import { type ErrorCode, expected, outcomeOf, refuse, type SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import type { Config, Context } from "../promises.ts";

export interface Call {
  context: Context;
  agent: AgentActor;
  /** Tells Agent Access what the agent did. Only `tool` below calls it, once for each call. */
  record(done: Pick<Done, "action" | "outcome" | "item" | "ms">): void;
  /** Id of the site that this call is about, once it is known that the agent may open it. */
  siteId?: string;
}

interface Definition<I extends z.ZodObject, O extends z.ZodObject> {
  title: string;
  description: string;
  scope: Scope;
  hints: {
    readOnlyHint: boolean;
    /** Something is lost that no version or trash brings back. */
    destructiveHint: boolean;
    idempotentHint: boolean;
    /** Reaches strangers or other servers. */
    openWorldHint: boolean;
  };
  /** Claude Code cuts results at 25,000 tokens unless a tool asks for more. */
  maxResultChars?: number;
  ui?: { resourceUri: string; visibility: ("app" | "model")[] };
  /** What Agent Kit has to know beyond the scope: https://github.com/levanify/agent-kit/blob/main/docs/product-contract.md */
  kit?: Omit<KitTool, "v" | "scope" | "requires" | "home"> & {
    requires?: (keyof z.input<I> & string)[];
    home?: { search: keyof z.input<I> & string };
  };
  input: I;
  output: O;
  run(
    args: z.output<I>,
    call: Call,
  ): Promise<{ text: string; data: z.input<O>; items?: KitItem[] }>;
}

export type RegisterTool = (name: string, server: McpServer, session: Call) => void;

export const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export function tool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Definition<I, O>,
): RegisterTool {
  const { title, description, scope, hints, maxResultChars, output, kit, ui } = definition;
  // Strict for every tool: a misspelled option that is dropped does something else than asked,
  // such as publishing the newest version instead of the one to roll back to.
  const input = definition.input.strict();
  const contract: KitTool = { v: 1, scope, ...kit };
  // A panel reads by itself whenever somebody looks at it. That is nothing an agent did.
  const byPanel = hints.readOnlyHint && ui?.visibility.includes("model") === false;
  return (name, server, session) => {
    const report: Call["record"] = byPanel ? () => {} : session.record;
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: hearing(input, () => report({ action: name, outcome: "refused" })),
        outputSchema: output as z.ZodObject,
        annotations: { title, ...hints },
        _meta: {
          ...(maxResultChars && { "anthropic/maxResultSizeChars": maxResultChars }),
          ...(ui && { ui }),
          kit: contract,
        },
      },
      async (args) => {
        const start = performance.now();
        const call: Call = { ...session };
        const record = (outcome: Done["outcome"]) =>
          report({
            ...{ action: name, outcome, item: call.siteId },
            ms: performance.now() - start,
          });
        try {
          Effect.runSync(requireScope(call.agent, scope));
          const { text, data, items } = await definition.run(args as z.output<I>, call);
          record("ok");
          return {
            content: [{ type: "text", text }],
            structuredContent: data,
            ...(items && { _meta: { kit: { items } } }),
          };
        } catch (error) {
          const known = expected(error);
          const outcome = outcomeOf(error, hints.readOnlyHint);
          const unconfirmed = outcome === "unconfirmed";
          record(outcome);
          if (!known)
            console.error(`MCP tool ${name} failed`, error instanceof Error ? error.stack : "");
          return {
            content: [
              { type: "text", text: known ? explain(known) : unconfirmed ? UNCONFIRMED : FAILED },
            ],
            isError: true,
            ...(unconfirmed && { _meta: { kit: { unconfirmed } } }),
          };
        }
      },
    );
  };
}

/** The same schema, which also tells of input that it refuses. That never reaches the tool itself. */
function hearing(schema: z.ZodObject, refused: () => void) {
  const { validate, ...rest } = schema["~standard"];
  return {
    "~standard": {
      ...rest,
      async validate(value: unknown) {
        const checked = await validate(value);
        if (checked.issues) refused();
        return checked;
      },
    },
  };
}

const FAILED =
  "Error (internal): the server failed unexpectedly. Try once more. If it fails again, tell the person.";
const UNCONFIRMED =
  "Error (internal): the server failed unexpectedly, and part of this may have been done. Look at the current state with get_site or query_data before you try once more. If it fails again, tell the person.";

const NEXT_STEP: Record<ErrorCode, string> = {
  invalid: "Correct the input and call the tool again. get_guide explains the format.",
  unauthorized: "Trying again will not help. Tell the person what is needed.",
  forbidden: "Trying again will not help. Tell the person what is needed.",
  not_found: "Call list_sites to see the sites, or get_site to see what one contains.",
  conflict:
    "Read the current state again with query_data or get_site, then retry on top of it. Do not overwrite the other change.",
  limit: "Send less at a time or make the content smaller.",
  too_many: "Wait as long as it says, then try once more.",
  upstream: "Try once more. If it fails again, tell the person.",
};

function explain({ code, message, details }: SiteError): string {
  const current = details.currentVersion;
  const next =
    code === "conflict" && typeof current === "number"
      ? `The site has a newer version, by you or by someone else. Call read_files with version ${current} for the files you are changing, redo your change on top of them, and retry with base_version ${current}.`
      : NEXT_STEP[code];
  const extra = Object.keys(details).length ? `\nDetails: ${JSON.stringify(details)}` : "";
  return `Error (${code}): ${message}\nNext step: ${next}${extra}`;
}

export const siteInput = z
  .string()
  .min(1)
  .describe('The site: its id ("site_..."), its slug ("china-trip"), or any URL of it.');

/** Site id or slug from whatever the agent was given. */
export function siteKey(config: Config, input: string): string {
  const text = input.trim();
  if (!/[.:/]/.test(text)) return text;
  let url: URL | null = null;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {}
  const suffix = `.${config.sitesHost}`;
  if (url?.host.endsWith(suffix)) return url.host.slice(0, -suffix.length).replace(/--draft$/, "");
  const id = url?.host === new URL(config.appOrigin).host && url.pathname.split("/")[2];
  if (id) return id;
  throw refuse(
    "invalid",
    `"${text}" is not the address of a site on this server, whose sites are at *${suffix}.`,
  );
}

export async function openSite(call: Call, key: string, minimum?: Role): Promise<SiteWithRole> {
  const { context, agent } = call;
  const site = await context.services.sites.get(agent, siteKey(context.config, key), minimum);
  call.siteId = site.id;
  return site;
}

/** The boundary is random, so that nothing inside can pretend to close the block. */
export function untrusted(warning: string, text: string): string {
  const boundary = newId("untrusted");
  return `${warning}\n<${boundary}>\n${text}\n</${boundary}>`;
}

/**
 * Rules come from the newest version the person may see, so an editor's agent can fill a collection
 * before publishing.
 */
export async function dataContext(
  { context, agent }: Call,
  site: SiteWithRole,
  version?: Version,
): Promise<DataContext> {
  const { manifest } = version ?? (await context.services.sites.readVersion(site));
  return { siteId: site.id, manifest, actor: agent, membership: site.role };
}

export const siteOutput = {
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  role: z.enum(["owner", "editor", "viewer"]).describe("What this person may do on the site."),
  visibility: z.enum(["private", "organization", "public"]),
  url: z.string().describe("What visitors open. Nothing is there until a version is published."),
  draft_url: z.string().describe("The newest version. Opens for signed-in editors only."),
  draft_version: z.number().describe("Newest version. Use it as base_version."),
  live_version: z.number().nullable().describe("Version visitors see; null if never published."),
  last_change: z
    .object({ by: z.string(), at: z.string() })
    .nullable()
    .describe("Who saved the newest version, and when."),
};

export const describeSite = (site: SiteWithRole) => ({
  id: site.id,
  slug: site.slug,
  name: site.name,
  role: site.role,
  visibility: site.visibility,
  url: site.url,
  draft_url: site.draftUrl,
  draft_version: site.draftVersion,
  live_version: site.liveVersion,
  last_change: site.lastChange && { by: site.lastChange.by.label, at: site.lastChange.at },
});

export const WHO_CAN_OPEN: Record<SiteWithRole["visibility"], string> = {
  private: "Only the people it is shared with can open it.",
  organization: "Everyone in its organization can open it.",
  public: "Anyone on the internet can open it.",
};
