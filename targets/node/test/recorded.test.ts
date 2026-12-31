import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { open } from "@agent-sites/core/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Effect } from "effect";
import { expect, onTestFinished, test } from "vitest";
import { startServer } from "../src/server.ts";
import { readSettings } from "../src/settings.ts";

test("agents learn where to sign in, and a server that stops first tells Agent Access what agents did", async () => {
  const told: unknown[] = [];
  /** An Agent Access that knows one agent, and takes its time to write down what that did. */
  const access = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url === "/v1/record") {
      await sleep(400);
      told.push(...(JSON.parse(body) as { actions: unknown[] }).actions);
    }
    const agent = {
      person: { id: "usr_ann", name: "Ann", email: "ann@example.com", confirmed: true },
      organizations: [
        {
          ...{ id: "org_acme", name: "Acme", role: "member" },
          rules: { shareOutside: true, sharePublicly: true },
        },
      ],
      principals: ["member:org_acme:usr_ann"],
      signedOutAt: null,
      agent: { id: "con_1", name: "Codex" },
      scopes: ["read"],
      organization: "org_acme",
    };
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/v1/agent" ? agent : {}));
  }).listen(0, "127.0.0.1");
  await once(access, "listening");
  // Its address is part of its settings, so the port has to be known before it starts.
  const probe = createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  const DATA_DIR = await mkdtemp(join(tmpdir(), "agent-sites-recorded-"));
  onTestFinished(async () => {
    access.close();
    await rm(DATA_DIR, { recursive: true });
  });

  const reading = readSettings({
    ...{
      DATA_DIR,
      PORT: String(port),
      AGENT_ACCESS_ID: "project_1",
      AGENT_ACCESS_SECRET: "a-secret-for-this-test",
    },
    AGENT_ACCESS_URL: `http://127.0.0.1:${(access.address() as AddressInfo).port}`,
  });
  const settings = await Effect.runPromise(reading);
  const server = await open(startServer(settings));
  const app = `http://localhost:${port}`;
  // agents learn where to sign in from here.
  const { headers } = await fetch(`${app}/mcp`, { method: "POST" });
  const about = /resource_metadata="([^"]+)"/.exec(headers.get("www-authenticate") ?? "")?.[1];
  expect(about).toBe(`${app}/.well-known/oauth-protected-resource/mcp`);
  expect(await (await fetch(about ?? "")).json()).toMatchObject({ resource: `${app}/mcp` });

  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${app}/mcp`), {
      requestInit: { headers: { authorization: "Bearer token" } },
    }),
  );
  await client.callTool({ name: "list_sites", arguments: {} });
  await client.close();
  // The rest of this request never comes. A container is killed ten seconds after it is asked to end.
  const half = connect(port, "localhost").on("error", () => {});
  onTestFinished(() => void half.destroy());
  await once(half, "connect");
  half.write("POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{");
  // An answer to what came later: the half was read.
  await fetch(about ?? "");
  const asked = performance.now();
  await server.close();
  expect(performance.now() - asked).toBeLessThan(8_000);
  expect(told).toMatchObject([
    { action: "list_sites", outcome: "ok", person: "usr_ann", connection: "con_1" },
  ]);
}, 20_000);
