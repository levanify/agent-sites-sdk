import type { Connecting } from "@agent-access/client/effect";
import type { Child } from "@agent-kit/product/html/jsx-runtime";
import { Copy } from "../layout.tsx";

/** Agents that run in someone else's cloud cannot reach a laptop or a plain http address. */
export function isPublic(appOrigin: string): boolean {
  const { protocol, hostname } = new URL(appOrigin);
  return (
    protocol === "https:" &&
    !/^(localhost|127\..*|10\..*|192\.168\..*|172\.(1[6-9]|2\d|3[01])\..*|\[.*\])$/.test(
      hostname,
    ) &&
    !/\.(localhost|local|internal|test)$/.test(hostname)
  );
}

interface Agent {
  name: string;
  where: string;
  /**
   * Connects from its maker's cloud, so this server must be on the public internet, and signs in by
   * itself, so it has no place for a key.
   */
  cloud?: boolean;
  /** `key` is null where the agent signs in by itself. */
  steps(url: string, key: string | null): Child[];
}

const json = (value: unknown) => JSON.stringify(value, null, 2);
const ALLOW = "Your browser opens. Sign in and choose what the agent may do.";
const bearer = (key: string) => `Bearer ${key}`;
const headers = (key: string | null) => key && { headers: { Authorization: bearer(key) } };

const AGENTS: Agent[] = [
  {
    name: "Claude",
    where: "Web, desktop and phone",
    cloud: true,
    steps: (url) => [
      <p>In Claude's settings, open Connectors and choose to add a custom connector.</p>,
      <>
        <p>Paste this address.</p>
        <Copy text={url} label="the address for Claude" />
      </>,
      <p>{ALLOW}</p>,
      <small>
        Works on every plan; the free plan allows one custom connector. On Team and Enterprise an
        owner has to add it.
      </small>,
    ],
  },
  {
    name: "Claude Code",
    where: "Terminal and editor",
    steps: (url, key) => [
      <>
        <p>Run this in a terminal.</p>
        <Copy
          text={`claude mcp add --transport http agent-sites ${url}${key ? ` --header "Authorization: ${bearer(key)}"` : ""}`}
          label="the Claude Code command"
        />
        <small>
          This adds it to the current folder only. Put <code>--scope user</code> after{" "}
          <code>add</code> to have it everywhere.
        </small>
      </>,
      key ? (
        <p>Start Claude Code and ask it for a site.</p>
      ) : (
        <p>
          Start Claude Code, type <code>/mcp</code> and choose agent-sites. {ALLOW}
        </p>
      ),
    ],
  },
  {
    name: "Codex",
    where: "App, terminal and editor",
    steps: (url, key) =>
      key
        ? [
            <>
              <p>Put the key where Codex finds it, and run this in a terminal.</p>
              <Copy
                text={`export AGENT_SITES_KEY=${key}\ncodex mcp add agent-sites --url ${url} --bearer-token-env-var AGENT_SITES_KEY`}
                label="the Codex commands"
              />
            </>,
            <p>
              Keep the first line in your shell's profile, because Codex needs it on every start.
            </p>,
          ]
        : [
            <>
              <p>Run this in a terminal.</p>
              <Copy text={`codex mcp add agent-sites --url ${url}`} label="the Codex command" />
            </>,
            <>
              <p>Then sign in.</p>
              <Copy text="codex mcp login agent-sites" label="the Codex sign-in command" />
            </>,
            <p>{ALLOW}</p>,
          ],
  },
  {
    name: "Antigravity",
    where: "App, terminal and editor",
    steps: (url, key) => [
      <>
        <p>
          Add this to <code>~/.gemini/config/mcp_config.json</code>. If the file already lists
          servers, add only the agent-sites entry.
        </p>
        <Copy
          text={json({ mcpServers: { "agent-sites": { serverUrl: url, ...headers(key) } } })}
          label="the Antigravity settings"
        />
      </>,
      <p>Restart Antigravity. {!key && ALLOW}</p>,
    ],
  },
  {
    name: "Grok Build",
    where: "Formerly Cursor",
    steps: (url, key) => [
      <>
        <p>
          Add this to <code>.cursor/mcp.json</code> in your project, or in your home folder to have
          it everywhere.
        </p>
        <Copy
          text={json({ mcpServers: { "agent-sites": { url, ...headers(key) } } })}
          label="the Grok Build settings"
        />
      </>,
      <p>Open the MCP settings and connect agent-sites. {!key && ALLOW}</p>,
    ],
  },
  {
    name: "VS Code",
    where: "GitHub Copilot",
    steps: (url, key) => [
      <>
        <p>
          Add this to <code>.vscode/mcp.json</code> in your project.
        </p>
        <Copy
          text={json({ servers: { "agent-sites": { type: "http", url, ...headers(key) } } })}
          label="the VS Code settings"
        />
      </>,
      <p>Start the server from that file. {!key && ALLOW}</p>,
    ],
  },
  {
    name: "ChatGPT",
    where: "Business and Enterprise only",
    cloud: true,
    steps: (url) => [
      <p>
        You need a Business, Enterprise or Edu workspace: other plans cannot add their own server.
        On Business, an admin or owner has to do it.
      </p>,
      <>
        <p>In the workspace settings, create a custom MCP server with this address and OAuth.</p>
        <Copy text={url} label="the address for ChatGPT" />
      </>,
      <p>{ALLOW}</p>,
    ],
  },
  {
    name: "Manus",
    where: "Web",
    cloud: true,
    steps: (url) => [
      <>
        <p>Add a custom connector by MCP server URL, with this address.</p>
        <Copy text={url} label="the address for Manus" />
      </>,
      <p>{ALLOW}</p>,
    ],
  },
];

/** One row per agent; opening it shows the steps with this server's real address and key. */
export function AgentInstructions({
  appOrigin,
  connecting: { address, key },
}: {
  appOrigin: string;
  connecting: Connecting;
}) {
  const reachable = isPublic(appOrigin);
  const agents = AGENTS.filter(({ cloud }) => !(cloud && key));
  return (
    <div class="agents">
      {agents.map(({ name, where, cloud, steps }) => (
        <details name="agent">
          <summary>
            <strong>{name}</strong>
            <small>{where}</small>
          </summary>
          <div class="inside stack">
            {cloud && !reachable && (
              <p class="notice">
                {name} cannot reach this server yet. It connects from the internet, and{" "}
                {new URL(appOrigin).host} is only visible on this machine or network. Put the server
                on a public https address first.
              </p>
            )}
            <ol class="steps">
              {steps(address, key).map((step) => (
                <li>
                  <div class="stack">{step}</div>
                </li>
              ))}
            </ol>
          </div>
        </details>
      ))}
    </div>
  );
}
