import { exec } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import { refuse } from "../src/errors.ts";
import { acme, ann, bob, member, setup } from "./mcp-support.ts";
import { testConfig } from "./support.ts";

const everyone = { read: "anyone", create: "anyone", update: "anyone", delete: "anyone" };
const siteJson = (extra: object = {}) => ({
  path: "site.json",
  content: JSON.stringify({ format: 1, name: "Trip", ...extra }),
});
const page = { path: "index.html", content: "<h1>Hello</h1>\n<p>Beijing</p>\n" };

describe("permissions", () => {
  test("a misspelled option is refused, not ignored", async () => {
    const { connect, context } = await setup();
    const { client, call, ok } = await connect(ann, { era: "legacy" });
    await ok("create_site", { name: "Trip" });
    await ok("publish_site", { site: "trip" });
    await ok("edit_files", {
      site: "trip",
      base_version: 1,
      message: "second",
      changes: [{ path: "a.txt", content: "a" }],
    });

    const wrong = await call("publish_site", { site: "trip", version_number: 1 }).catch(String);
    expect(JSON.stringify(wrong)).toContain("version_number");
    expect((await context.services.sites.get(ann, "trip")).liveVersion).toBe(1);

    const { tools } = await client.listTools();
    for (const { name, inputSchema } of tools)
      expect(inputSchema.additionalProperties, name).toBe(false);
  });

  test("a tool without its scope is listed but fails with what to ask for", async () => {
    const { connect } = await setup();
    const { client, call } = await connect(ann, { scopes: ["read"] });
    expect((await client.listTools()).tools).toHaveLength(15);
    for (const [name, args, scope] of [
      ["create_site", { name: "Trip" }, "write"],
      ["publish_site", { site: "trip" }, "publish"],
      ["trash_site", { site: "trip" }, "publish"],
    ] as const) {
      const { isError, text } = await call(name, args);
      expect(isError, name).toBe(true);
      expect(text).toContain(`does not have the "${scope}" permission`);
    }
  });

  test("whoever is not an editor gets the live version, its rules, and no site.json", async () => {
    const { connect, context, visitorWrites } = await setup();
    const owner = await connect(ann);
    const guarded = siteJson({ collections: { notes: { access: { create: "anyone" } } } });
    const { id } = (await owner.ok("create_site", { name: "Trip", files: [page, guarded] })).data;
    await owner.ok("publish_site", { site: "trip" });
    await visitorWrites("trip", "notes", [{ email: "private@example.com" }]);
    await context.services.sites.share(ann, id, { principal: member(bob), role: "viewer" });
    await owner.ok("edit_files", {
      site: "trip",
      base_version: 1,
      message: "Not ready",
      changes: [
        siteJson({ collections: { notes: { access: everyone } } }),
        { ...page, path: "secret.html" },
      ],
    });

    const reader = await connect(bob);
    const seen = await reader.ok("get_site", { site: "trip" });
    expect(seen.data.files.map((file: { path: string }) => file.path)).toEqual(["index.html"]);
    expect(seen.data.versions).toEqual([]);
    expect(seen.data.collections).toEqual([]);
    const draft = await reader.call("read_files", { site: "trip", version: 2 });
    expect(draft.text).toMatch(/^Error \(forbidden\)/);
    const notes = await reader.call("query_data", { site: "trip", collection: "notes" });
    expect(notes.text).toMatch(/^Error \(forbidden\)/);
    expect((await owner.ok("query_data", { site: "trip", collection: "notes" })).data.total).toBe(
      1,
    );
  });

  test("a site that is only public is not there for an agent, as if it did not exist", async () => {
    const { connect, context, people } = await setup();
    const owner = await connect(ann);
    const { id } = (await owner.ok("create_site", { name: "Trip", files: [page] })).data;
    await owner.ok("publish_site", { site: id });
    await context.services.sites.share(ann, id, { principal: "everyone", role: "viewer" });
    const { call, ok } = await connect(bob);
    expect((await ok("list_sites")).data.sites).toEqual([]);
    for (const [name, args] of [
      ["get_site", {}],
      ["read_files", {}],
      ["publish_site", {}],
    ] as const) {
      const real = await call(name, { ...args, site: id });
      expect(real.text, name).toMatch(/^Error \(not_found\)/);
      const none = await call(name, { ...args, site: "site_none" });
      expect(real.text.replaceAll(id, "X"), name).toBe(none.text.replaceAll("site_none", "X"));
    }
    // Sharing it is what makes the difference, and taking that away ends it for the agent too.
    const { sites } = context.services;
    const team = `organization:${acme}` as const;
    await sites.share(ann, id, { principal: team, role: "viewer" });
    expect((await ok("get_site", { site: id })).data).toMatchObject({ visibility: "public" });
    await sites.unshare(ann, id, team);
    expect((await call("get_site", { site: id })).isError).toBe(true);
    await sites.share(ann, id, { principal: team, role: "viewer" });
    people.leave(bob.userId, acme);
    await expect(call("get_site", { site: id })).rejects.toThrow();
  });

  test("an agent that was disconnected is out on its next call", async () => {
    const { connect, people } = await setup();
    const { ok, call, token } = await connect(ann);
    await ok("create_site", { name: "Trip" });
    people.disallow(token);
    await expect(call("list_sites")).rejects.toThrow();
  });

  test("an agent works in the organization it was connected for, or on what is personal", async () => {
    const { connect } = await setup();
    const team = await connect(ann);
    const alone = await connect(ann, { organization: null });
    await team.ok("create_site", { name: "Team" });
    await alone.ok("create_site", { name: "Own" });
    const slugs = async ({ ok }: typeof team) =>
      (await ok("list_sites")).data.sites.map(({ slug }: { slug: string }) => slug);
    expect(await slugs(team)).toEqual(["team"]);
    expect(await slugs(alone)).toEqual(["own"]);
    expect((await team.call("get_site", { site: "own" })).text).toMatch(/^Error \(not_found\)/);
  });

  test("publishing says who can open the site and what a person still has to do", async () => {
    const { connect } = await setup();
    const { ok } = await connect(ann);
    const files = [
      page,
      siteJson({
        collections: { signups: { access: { create: "anyone" } } },
        hosts: ["tile.openstreetmap.org"],
        sources: {
          crm: {
            url: "https://api.example.com/x",
            into: "signups",
            headers: { Authorization: "Bearer {{secret:CRM_TOKEN}}" },
          },
        },
      }),
    ];
    const { id } = (await ok("create_site", { name: "Trip", files })).data;
    const { data, text } = await ok("publish_site", { site: "trip" });
    expect(data).toMatchObject({
      version: 1,
      visibility: "private",
      hosts_awaiting_approval: ["tile.openstreetmap.org"],
      secrets_missing: ["CRM_TOKEN"],
      console_url: `http://localhost:8787/sites/${id}`,
    });
    expect(text).toContain(
      "Only the people it is shared with can open it. Only a person can change that",
    );
    expect(text).toContain(
      "signups: anyone who can open the site can add; only editors can read, change and delete.",
    );
    const refreshed = await ok("refresh_source", { site: "trip", source: "crm" });
    expect(refreshed.data.state).toBe("waiting");
    expect(refreshed.text).toContain(data.console_url);
  });

  test("a trashed site is gone, and the reply says how to get it back", async () => {
    const { connect } = await setup();
    const { call, ok } = await connect(ann);
    await ok("create_site", { name: "Trip" });
    expect((await ok("trash_site", { site: "trip" })).text).toContain("restore it for 30 days");
    expect((await call("get_site", { site: "trip" })).text).toMatch(
      /^Error \(not_found\)[\s\S]*list_sites/,
    );
  });

  test("an unexpected failure gives nothing away", async () => {
    const { connect, context } = await setup();
    const { call } = await connect(ann);
    context.services.sites.list = async () => {
      throw new Error("password=hunter2");
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { isError, text } = await call("list_sites");
    log.mockRestore();
    expect(isError).toBe(true);
    expect(text).toContain("failed unexpectedly");
    expect(text).not.toContain("hunter2");
  });

  test("a refusal because another server is gone leaves nothing to look up", async () => {
    const { connect, context, people } = await setup();
    const { call } = await connect(ann);
    context.services.sites.create = async () => {
      throw refuse("upstream", "The other server did not answer.");
    };
    const { isError, text, meta } = await call("create_site", { name: "Trip" });
    expect(isError).toBe(true);
    expect(text).toContain("Error (upstream): The other server did not answer.");
    expect(meta?.kit?.unconfirmed).toBeUndefined();
    expect(people.actions.at(-1)).toMatchObject({ action: "create_site", outcome: "failed" });
  });
});

test("the commands in upload and download links work in a real shell", async () => {
  const server = createServer(async (incoming, outgoing) => {
    const { transfer } = running.context.services;
    const token = incoming.url?.split("/").at(-1) as string;
    if (incoming.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const version = await transfer.receiveUpload(token, async () => Buffer.concat(chunks));
      outgoing.end(String(version.number));
    } else {
      const response = await transfer.sendDownload(token);
      outgoing.end(new Uint8Array(await response.arrayBuffer()));
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const running = await setup({ ...testConfig, appOrigin: `http://127.0.0.1:${port}` });
  const folder = await mkdtemp(join(tmpdir(), "agent-sites-"));
  const shell = promisify(exec);
  try {
    const { ok } = await running.connect(ann);
    await ok("create_site", { name: "Trip", files: [page] });
    const down = await ok("get_download_link", { site: "trip" });
    await shell(down.data.command, { cwd: folder });
    await writeFile(join(folder, "trip/files/new.txt"), "from the shell");
    await writeFile(join(folder, "trip/files/.env"), "KEY=1");

    const up = await ok("get_upload_link", { site: "trip", base_version: 1, message: "Upload" });
    const { stdout } = await shell(up.data.command.replace("./site", "./trip/files"), {
      cwd: folder,
    });
    expect(stdout).toBe("2");
    const { data } = await ok("get_site", { site: "trip" });
    expect(data.files.map((file: { path: string }) => file.path)).toEqual([
      "index.html",
      "new.txt",
      "site.json",
    ]);
  } finally {
    server.close();
    await rm(folder, { recursive: true });
  }
});
