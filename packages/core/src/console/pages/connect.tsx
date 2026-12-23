import type { Connection, Scope, SiteWithRole } from "../../contracts.ts";
import { SiteError } from "../../errors.ts";
import { Copy, Field, htmlPage } from "../layout.tsx";
import { AgentInstructions, mcpUrl } from "./agents.tsx";
import {
  Act,
  count,
  done,
  Flash,
  once,
  type PageHandler,
  Section,
  text,
  unknownForm,
  type Visit,
  When,
} from "./shared.tsx";

const SCOPES: Record<Scope, string> = {
  read: "Read sites and their data",
  write: "Make drafts and change data",
  publish: "Publish, so visitors see the change",
};

export const connectPage: PageHandler = async (visit, form) => {
  const { services, user, viewer, url, config } = visit;
  if (form) return change(visit, form);
  const [connections, sites] = await Promise.all([
    services.auth.connections(user),
    services.sites.list(user),
  ]);
  return htmlPage({
    title: "Agents",
    user: viewer,
    tab: "connect",
    children: (
      <>
        <Flash url={url} />
        <div class="stack prose">
          <h1>Connect an agent</h1>
          <p>
            Every agent connects to the same address and works on the same sites. It can do what you
            allow and never more than you can do yourself.
          </p>
          <Copy text={mcpUrl(config.appOrigin)} label="the address of this server" />
        </div>
        <Section id="agents" title="How to connect">
          <AgentInstructions appOrigin={config.appOrigin} />
        </Section>
        <Section id="connections" title="Connected now">
          {connections.length === 0 && (
            <p>Nothing yet. An agent shows up here once you allow it.</p>
          )}
          <ul class="list">
            {connections.map((connection) => (
              <ConnectionRow connection={connection} sites={sites} now={visit.now} />
            ))}
          </ul>
        </Section>
        <Section id="keys" title="API keys">
          <p class="prose">
            For scripts, and for agents that cannot sign in through a browser. Send the key as{" "}
            <code>Authorization: Bearer</code>. Anyone who has the key can use it as you.
          </p>
          <KeyForm sites={sites} />
        </Section>
      </>
    ),
  });
};

function ConnectionRow({
  connection,
  sites,
  now,
}: {
  connection: Connection;
  sites: SiteWithRole[];
  now: Date;
}) {
  const names = connection.siteIds?.map((id) => sites.find((site) => site.id === id)?.name);
  const known = names?.filter((name) => name !== undefined);
  return (
    <li>
      <div class="stack tight">
        <h3>{connection.name}</h3>
        <p>
          {connection.scopes.map((scope) => SCOPES[scope]).join(". ")}.{" "}
          {known
            ? `Only on: ${known.join(", ") || "sites you can no longer open"}.`
            : "On all your sites."}
        </p>
        <small>
          {connection.kind === "api_key" ? "API key. " : ""}
          {connection.lastUsedAt ? (
            <>
              Last used <When at={connection.lastUsedAt} now={now} />
            </>
          ) : (
            "Never used"
          )}
        </small>
      </div>
      <Act
        action="disconnect"
        values={{ connection: connection.id }}
        confirm={`Disconnect ${connection.name}? It loses access at once. Sites it made stay.`}
        label={`Disconnect ${connection.name}`}
      >
        Disconnect
      </Act>
    </li>
  );
}

function KeyForm({ sites }: { sites: SiteWithRole[] }) {
  return (
    <details>
      <summary>Create an API key</summary>
      <form method="post" class="stack inside">
        <Field
          label="Name"
          name="name"
          hint="So you know later what it is for."
          required
          maxlength={60}
        />
        <fieldset>
          <legend>What it may do</legend>
          {(Object.keys(SCOPES) as Scope[]).map((scope) => (
            <label class="choice">
              <input type="checkbox" name="scope" value={scope} checked={scope === "read"} />
              {SCOPES[scope]}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>Where</legend>
          <label class="choice">
            <input type="radio" name="where" value="all" checked />
            All your sites, also ones added later
          </label>
          <label class="choice">
            <input type="radio" name="where" value="chosen" />
            Only the sites you choose
          </label>
        </fieldset>
        <fieldset class="only-chosen">
          <legend>Sites</legend>
          {sites.map((site) => (
            <label class="choice">
              <input type="checkbox" name="site" value={site.id} />
              {site.name}
            </label>
          ))}
          {sites.length === 0 && <p>You have no sites yet.</p>}
        </fieldset>
        <button type="submit" name="do" value="create-key" class="main">
          Create key
        </button>
      </form>
    </details>
  );
}

async function change(visit: Visit, form: FormData): Promise<Response> {
  const { auth } = visit.services;
  switch (form.get("do")) {
    case "disconnect":
      await auth.revoke(visit.user, text(form, "connection", "the connection"));
      return done("/connect", "disconnected");
    case "create-key": {
      const scopes = form.getAll("scope") as Scope[];
      if (!scopes.every((scope) => Object.hasOwn(SCOPES, scope))) throw unknownForm();
      if (!scopes.length)
        throw new SiteError("invalid", "Choose at least one thing the key may do.");
      const siteIds = form.get("where") === "all" ? null : (form.getAll("site") as string[]);
      if (siteIds?.length === 0)
        throw new SiteError("invalid", "Choose at least one site, or all your sites.");
      const { connection, key } = await auth.createApiKey(visit.user, {
        name: text(form, "name", "a name for the key"),
        scopes,
        siteIds,
      });
      return once(visit, {
        title: `Key for ${connection.name}`,
        tab: "connect",
        text: key,
        label: "the key",
        back: "/connect",
        children: (
          <p>
            Copy it now: it is not shown again. If you lose it, disconnect it and create another.{" "}
            {connection.siteIds
              ? `It works on ${count(connection.siteIds.length, "site")}.`
              : "It works on all your sites."}
          </p>
        ),
      });
    }
    default:
      throw unknownForm();
  }
}
