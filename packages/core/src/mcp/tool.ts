/** What the tools share: how one is made, how it answers and refuses, and how it finds its site. */
import type { KitItem, KitTool } from "@agent-kit/product";
import {
  type About,
  action,
  type InputOf,
  isAbout,
  type Outcome,
  type Refusal,
  type Refusals,
  reply,
  type Tool,
} from "@agent-kit/product/effect";
import { Context, Effect, Result, Schema } from "effect";
import { requireScope } from "../actors.ts";
import {
  type AgentActor,
  type DataContext,
  type Role,
  type Scope,
  Sites,
  type SiteWithRole,
  type Version,
} from "../contracts.ts";
import { type ErrorCode, isSiteError, refuse, SITE_ERRORS, type SiteError } from "../errors.ts";
import { newId } from "../ids.ts";
import { type Config, Settings } from "../ports.ts";

/** The agent that calls. */
export class Agent extends Context.Service<Agent, AgentActor>()("@agent-sites/core/Agent") {}

type Fields = Schema.Struct.Fields;

interface Definition<Name extends string, I extends Fields, O extends Schema.Constraint, R>
  extends Pick<About<Name>, "name" | "description" | "destructive" | "hidden" | "opensPanel"> {
  title: string;
  scope: Scope;
  /** Said of what changes something. What only reads can always be repeated. */
  idempotent?: boolean;
  /** What Agent Kit has to know beyond the scope: https://github.com/levanify/agent-kit/blob/main/docs/product-contract.md */
  kit?: Omit<KitTool, "v" | "scope">;
  input: I;
  output: O;
  run(
    input: InputOf<I>,
    agent: AgentActor,
  ): Effect.Effect<{ text: string; data: O["Type"]; items?: KitItem[] }, SiteError, R>;
}

/** Wrong input is told first, then a missing permission, and only then is anything done. */
export const tool = <
  const Name extends string,
  const I extends Fields,
  O extends Schema.Constraint,
  R,
>({
  output,
  run,
  ...about
}: Definition<Name, I, O, R>) =>
  action({
    idempotent: about.scope === "read",
    ...about,
    announced: true,
    answer: output,
    errors: SITE_ERRORS,
    run: Effect.fnUntraced(function* (input) {
      const agent = yield* Agent;
      yield* Effect.fromResult(requireScope(agent, about.scope));
      const { text, data, items } = yield* run(input, agent);
      return reply(data, { content: [{ type: "text", text }], items });
    }),
  });

/** Reaches strangers or other servers. */
const OPEN_WORLD = new Set(["publish_site", "trash_site", "write_data", "refresh_source"]);
/** Claude Code cuts results at 25,000 tokens unless a tool asks for more. */
const LONG: Record<string, number> = {
  ...{ get_guide: 100_000, read_files: 200_000, query_data: 200_000 },
};

const DRAFT = "https://json-schema.org/draft/2020-12/schema";

export function dress(made: Tool, { name, title, opensPanel, hidden }: About): Tool {
  const most = LONG[name];
  return {
    ...made,
    inputSchema: { $schema: DRAFT, ...made.inputSchema },
    ...(made.outputSchema && { outputSchema: { $schema: DRAFT, ...made.outputSchema } }),
    annotations: { title, ...made.annotations, openWorldHint: OPEN_WORLD.has(name) },
    _meta: {
      ...made._meta,
      ...(most && { "anthropic/maxResultSizeChars": most }),
      ...(opensPanel &&
        !hidden && { ui: { ...(made._meta?.ui as object), visibility: ["model"] } }),
    },
  };
}

const DEFECT = 500;

/** What Agent Access is told of a call that ended with this status. */
export function outcomeOf(status: number, about?: Pick<About, "scope">): Outcome {
  if (status < 500) return "refused";
  // A defect can come after something was saved, and then nobody knows. A refusal says what happened.
  return status !== DEFECT || about?.scope === "read" ? "failed" : "unconfirmed";
}

const FAILED =
  "Error (internal): the server failed unexpectedly. Try once more. If it fails again, tell the person.";
const UNCONFIRMED =
  "Error (internal): the server failed unexpectedly, and part of this may have been done. Look at the current state with get_site or query_data before you try once more. If it fails again, tell the person.";

/** Input that does not fit its schema. */
const WRONG_INPUT = "wrong_input";

export const refusals: Partial<Refusals> = {
  invalid: (problems) => ({
    ...{ _tag: "WrongInput", status: 400, code: WRONG_INPUT },
    message: problems
      .map(({ path, message }) => (path.length ? `${path.join(".")}: ${message}` : message))
      .join(", "),
  }),
  tool: (refusal, about) => {
    const unconfirmed = outcomeOf(refusal.status, about) === "unconfirmed";
    return {
      content: [{ type: "text", text: sentence(refusal, about, unconfirmed) }],
      isError: true,
      ...(unconfirmed && { _meta: { kit: { unconfirmed } } }),
    };
  },
};

function sentence(refusal: Refusal, about: About | undefined, unconfirmed: boolean): string {
  if (isSiteError(refusal)) return explain(refusal);
  if (refusal.code === WRONG_INPUT)
    return `Input validation error: Invalid arguments for tool ${about?.name}: ${refusal.message}`;
  return unconfirmed ? UNCONFIRMED : FAILED;
}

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

export const siteInput = Schema.String.check(Schema.isMinCodePoints(1)).annotate({
  description: 'The site: its id ("site_..."), its slug ("china-trip"), or any URL of it.',
});

/** Site id or slug from whatever the agent was given. */
export function siteKey(
  config: Pick<Config, "appOrigin" | "sitesHost">,
  input: string,
): Result.Result<string, SiteError> {
  const text = input.trim();
  if (!/[.:/]/.test(text)) return Result.succeed(text);
  const url = URL.parse(text.includes("://") ? text : `https://${text}`);
  const suffix = `.${config.sitesHost}`;
  if (url?.host.endsWith(suffix))
    return Result.succeed(url.host.slice(0, -suffix.length).replace(/--draft$/, ""));
  const id = url?.host === new URL(config.appOrigin).host && url.pathname.split("/")[2];
  if (id) return Result.succeed(id);
  return Result.fail(
    refuse(
      "invalid",
      `"${text}" is not the address of a site on this server, whose sites are at *${suffix}.`,
    ),
  );
}

/** The site, if the agent may open it. From here on the report of the call names it. */
export const openSite = Effect.fnUntraced(function* (key: string, minimum?: Role) {
  const id = yield* Effect.fromResult(siteKey(yield* Settings, key));
  const site = yield* (yield* Sites).get(yield* Agent, id, minimum);
  yield* isAbout(site.id);
  return site;
});

/** The boundary is random, so that nothing inside can pretend to close the block. */
export function untrusted(warning: string, text: string): string {
  const boundary = newId("untrusted");
  return `${warning}\n<${boundary}>\n${text}\n</${boundary}>`;
}

/**
 * Rules come from the newest version the person may see, so an editor's agent can fill a collection
 * before publishing.
 */
export const dataContext = Effect.fnUntraced(function* (site: SiteWithRole, version?: Version) {
  const { manifest } = version ?? (yield* (yield* Sites).readVersion(site));
  return {
    ...{ siteId: site.id, manifest, actor: yield* Agent, membership: site.role },
  } satisfies DataContext as DataContext;
});

const text = Schema.String;
export const siteOutput = {
  id: text,
  slug: text,
  name: text,
  role: Schema.Literals(["owner", "editor", "viewer"]).annotate({
    description: "What this person may do on the site.",
  }),
  visibility: Schema.Literals(["private", "organization", "public"]),
  url: text.annotate({
    description: "What visitors open. Nothing is there until a version is published.",
  }),
  draft_url: text.annotate({
    description: "The newest version. Opens for signed-in editors only.",
  }),
  draft_version: Schema.Finite.annotate({
    description: "Newest version. Use it as base_version.",
  }),
  live_version: Schema.NullOr(Schema.Finite).annotate({
    description: "Version visitors see; null if never published.",
  }),
  last_change: Schema.NullOr(Schema.Struct({ by: text, at: text })).annotate({
    description: "Who saved the newest version, and when.",
  }),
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
