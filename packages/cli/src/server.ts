/** One Agent Sites server, through what it offers everyone: MCP tools, transfer links, import. */
import packageJson from "../package.json" with { type: "json" };
import { CliError, type FailureCode } from "./errors.ts";

const PROTOCOL = "2026-07-28";
const TOOL_MS = 120_000;
const TRANSFER_MS = 15 * 60_000;

/** What `list_sites`, `get_site` and `create_site` return about a site. */
export interface SiteInfo {
  id: string;
  slug: string;
  name: string;
  role: string;
  visibility: string;
  url: string;
  draft_url: string;
  draft_version: number;
  live_version: number | null;
}

export interface Published {
  version: number;
  url: string;
  who_can_open: string;
  hosts_awaiting_approval: string[];
  secrets_missing: string[];
  console_url: string;
}

export interface Imported {
  id: string;
  slug: string;
  name: string;
  url: string;
  draftUrl: string;
  draftVersion: number;
}

interface ToolResult<T> {
  isError?: boolean;
  content: { text?: string }[];
  structuredContent: T;
}

export class Server {
  readonly origin: string;
  readonly #key: string;
  constructor({ origin, key }: { origin: string; key: string }) {
    this.origin = origin;
    this.#key = key;
  }

  consoleUrl(siteId: string) {
    return `${this.origin}/sites/${siteId}`;
  }

  /** One stateless MCP request. */
  async tool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const response = await this.#send(`${this.origin}/mcp`, TOOL_MS, {
      method: "POST",
      headers: {
        ...this.#auth(),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": {
              name: "agent-sites-cli",
              version: packageJson.version,
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await response.text();
    const streamed = response.headers.get("content-type")?.startsWith("text/event-stream");
    // One request has one answer, so a stream holds a single message with data.
    const message = parse(streamed ? (text.match(/^data: ?(\{.*)$/m)?.[1] ?? "") : text) as {
      result?: ToolResult<T>;
      error?: { message: string };
    } | null;
    if (!message?.result)
      throw new CliError(
        "failed",
        message?.error?.message ??
          `${this.origin}/mcp answered ${response.status}, but not as an Agent Sites server does.`,
      );
    if (message.result.isError) throw toolError(message.result.content[0]?.text ?? "");
    return message.result.structuredContent;
  }

  /** The link carries its own permission, so the key stays out of it. */
  async upload(url: string, archive: Uint8Array): Promise<{ version: number }> {
    const response = await this.#send(url, TRANSFER_MS, {
      method: "PUT",
      headers: { "content-type": "application/gzip" },
      body: archive as BodyInit,
    });
    return response.json();
  }

  async download(site: string, includeData: boolean): Promise<Uint8Array> {
    const { url } = await this.tool<{ url: string }>("get_download_link", {
      site,
      include_data: includeData,
    });
    const response = await this.#send(url, TRANSFER_MS, {});
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new CliError("failed", "The download broke off. Try again.");
    }
  }

  /** A new site from an archive, data included. */
  async importArchive(archive: Uint8Array, name?: string): Promise<Imported> {
    const query = name ? `?name=${encodeURIComponent(name)}` : "";
    const response = await this.#send(`${this.origin}/transfer/import${query}`, TRANSFER_MS, {
      method: "POST",
      headers: { ...this.#auth(), "content-type": "application/gzip" },
      body: archive as BodyInit,
    });
    return response.json();
  }

  #auth() {
    return { authorization: `Bearer ${this.#key}` };
  }

  async #send(url: string, timeout: number, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      const reason = (error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name;
      throw new CliError(
        "failed",
        `Could not reach ${new URL(url).origin} (${reason}). Check the address and that the server is running.`,
      );
    }
    if (response.status >= 300 && response.status < 400)
      throw new CliError(
        "failed",
        `${new URL(url).origin} sends visitors on to ${response.headers.get("location")}. Sign in to that address instead.`,
      );
    if (response.status === 401)
      throw new CliError(
        "signed_out",
        `${this.origin} did not accept the API key. Make a new one at ${this.origin}/connect, then run: agent-sites login ${this.origin}`,
      );
    if (response.ok) return response;
    const body = parse(await response.text()) as {
      error?: { code?: string; message?: string; currentVersion?: number };
    } | null;
    throw new CliError(
      failureCode(body?.error?.code),
      body?.error?.message ?? `${new URL(url).origin} answered ${response.status}.`,
      body?.error?.currentVersion ? { currentVersion: body.error.currentVersion } : {},
    );
  }
}

const failureCode = (code?: string): FailureCode => (code === "conflict" ? "conflict" : "failed");

/** Tools answer failures as text for a model: "Error (code): message", a next step, details. */
function toolError(text: string): CliError {
  const [, code, message = text] =
    /^Error \((\w+)\): ([\s\S]*?)(?:\nNext step: |$)/.exec(text) ?? [];
  const details = parse(/\nDetails: (\{.*\})$/.exec(text)?.[1] ?? "");
  return new CliError(failureCode(code), message, (details as Record<string, unknown>) ?? {});
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
