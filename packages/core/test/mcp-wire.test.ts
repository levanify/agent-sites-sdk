/** What the endpoint answers, byte for byte, to messages that the official client never sends. */
import { expect, test } from "vitest";
import { ann, setup } from "./mcp-support.ts";

const BOTH = "application/json, text/event-stream";
const VERSION = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const call = (method: string, params: object = {}, id: unknown = 1) => ({
  jsonrpc: "2.0",
  ...(id !== null && { id }),
  method,
  params,
});
const tool = (name: string, args: unknown) => call("tools/call", { name, arguments: args });
const initialize = (protocolVersion: string) =>
  call("initialize", {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });

type Sent = { body?: unknown; method?: string; headers?: Record<string, string> };
const CASES: Record<string, Sent> = {
  "a first message of 2025": { body: initialize("2025-11-25") },
  "a first message of a version from the future": { body: initialize("2099-01-01") },
  "a ping": { body: call("ping") },
  "a notification": { body: call("notifications/initialized", {}, null) },
  "an unknown method": { body: call("tools/erase") },
  "an unknown tool": { body: tool("erase_everything", {}) },
  "a tool without a name": { body: call("tools/call", {}) },
  "a missing field": { body: tool("get_site", {}) },
  "a field that no tool has": { body: tool("get_site", { site: "x", force: true }) },
  "a field of the wrong kind": { body: tool("get_site", { site: 5 }) },
  "a site that is not there": { body: tool("get_site", { site: "nowhere" }) },
  "no arguments at all": { body: call("tools/call", { name: "list_sites" }) },
  "a list in place of arguments": { body: tool("list_sites", []) },
  "several mistakes at once": {
    body: tool("edit_files", { site: "", base_version: -1, message: "", changes: [{ path: 1 }] }),
  },
  "a wrong choice": { body: tool("get_guide", { topic: "poems" }) },
  "a page that is not there": { body: call("resources/read", { uri: "ui://agent-sites/none" }) },
  "a list of templates": { body: call("resources/templates/list") },
  "a list of resources": { body: call("resources/list") },
  "no JSON": { body: "{", headers: { "content-type": "application/json" } },
  "JSON that is no message": { body: { hello: "world" } },
  "another content type": { body: "{}", headers: { "content-type": "text/plain" } },
  "a client that takes only JSON": { body: call("ping"), headers: { accept: "application/json" } },
  "a version that nobody knows": {
    body: call("ping"),
    headers: { "mcp-protocol-version": "1999-01-01" },
  },
  "a request to listen": { method: "GET" },
  "the end of a session": { method: "DELETE" },
};

test.each(Object.entries(CASES))("%s", async (_, { body, method = "POST", headers }) => {
  const { people, send } = await setup();
  const response = await send({
    method,
    headers: {
      authorization: `Bearer ${people.allow(ann.userId, { name: "Codex" })}`,
      accept: BOTH,
      "content-type": "application/json",
      ...headers,
    },
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  expect({
    status: response.status,
    type: response.headers.get("content-type"),
    allow: response.headers.get("allow"),
    body: text && /json/.test(response.headers.get("content-type") ?? "") ? JSON.parse(text) : text,
  }).toMatchSnapshot();
});

test("a message of 2026", async () => {
  const { people, send } = await setup();
  const ask = async (method: string, params: object, more: Record<string, string> = {}) => {
    const _meta = { [VERSION]: "2026-07-28", [CAPABILITIES]: {} };
    const response = await send({
      method: "POST",
      headers: {
        authorization: `Bearer ${people.allow(ann.userId, { name: "Codex" })}`,
        accept: BOTH,
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...more,
      },
      body: JSON.stringify(call(method, { ...params, _meta })),
    });
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
  expect(await ask("server/discover", {})).toMatchSnapshot();
  expect(await ask("resources/list", {})).toMatchSnapshot();
  expect(
    await ask("tools/call", { name: "get_site", arguments: {} }, { "mcp-name": "get_site" }),
  ).toMatchSnapshot();
  expect(await ask("tools/erase", {})).toMatchSnapshot();
  expect(await ask("tools/call", { name: "get_site", arguments: {} })).toMatchSnapshot();
});
