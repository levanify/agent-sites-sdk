/**
 * Every tool, tried as everybody who could call it. A new tool does not compile until it has an
 * example here. The example is then run in both eras of MCP, by each role, without its scope, twice,
 * and with input nobody can mean.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Role, Scope } from "../src/contracts.ts";
import type { ToolName } from "../src/mcp/index.ts";
import { ann, bob, member, setup } from "./mcp-support.ts";
import { rowsOf } from "./support.ts";

interface Prepared {
  site: string;
  slug: string;
}
interface Example {
  scope: Scope;
  /** Who may do it with a site that is shared with them. */
  least: Role | "anyone";
  input(p: Prepared): Record<string, unknown>;
  /** A part of the answer that shows that it worked. */
  gives(p: Prepared): object;
  /** What the same call gives when it is sent once more: nothing changes, or it says why not. */
  again:
    | "changes nothing"
    /** Say why that is harmless. */
    | { repeats: string }
    | { refuses: RegExp };
}

const examples: Record<ToolName, Example> = {
  get_guide: {
    ...{ scope: "read", least: "anyone", again: "changes nothing" },
    input: () => ({ topic: "format" }),
    gives: () => ({ topic: "format", markdown: expect.stringContaining("site.json") }),
  },
  list_sites: {
    ...{ scope: "read", least: "viewer", again: "changes nothing" },
    input: () => ({ query: "prepar" }),
    gives: ({ site }) => ({ sites: [{ id: site, name: "Prepared", live_version: 1 }] }),
  },
  get_site: {
    ...{ scope: "read", least: "viewer", again: "changes nothing" },
    input: ({ site }) => ({ site }),
    gives: ({ site }) => ({
      ...{ id: site, draft_version: 2, live_version: 1, file_count: 3 },
      collections: [
        { collection: "stops", documents: 1, undeclared: false },
        { collection: "weather", documents: 0 },
      ],
      sources: [{ name: "weather", state: "never_run" }],
      versions: [{ number: 2 }, { number: 1, live: true }],
    }),
  },
  read_files: {
    ...{ scope: "read", least: "viewer", again: "changes nothing" },
    input: ({ site }) => ({ site, paths: ["index.html"] }),
    gives: () => ({ files: [{ path: "index.html" }], next_offset: null }),
  },
  query_data: {
    ...{ scope: "read", least: "viewer", again: "changes nothing" },
    input: ({ site }) => ({ site, collection: "stops" }),
    gives: () => ({ total: 1, documents: [{ id: "wall", rev: 1, data: { place: "Great Wall" } }] }),
  },
  preview_site: {
    ...{ scope: "read", least: "viewer", again: "changes nothing" },
    input: ({ site }) => ({ site }),
    gives: ({ site }) => ({ site_id: site, version: 2, page: "/" }),
  },
  load_preview: {
    ...{ scope: "read", least: "viewer", again: "changes nothing" },
    input: ({ site }) => ({ site, path: "/_sites/data/stops" }),
    gives: () => ({ status: 200, body: expect.stringContaining("Great Wall") }),
  },
  get_download_link: {
    ...{ scope: "read", least: "viewer" },
    again: { repeats: "Each link reads, and ends by itself." },
    input: ({ site }) => ({ site }),
    gives: () => ({ url: expect.stringMatching(/\/transfer\/[\w-]+$/) }),
  },
  create_site: {
    ...{ scope: "write", least: "anyone" },
    again: { repeats: "It makes another private draft. It has no key that would tell a retry." },
    input: () => ({ name: "Second" }),
    gives: () => ({ name: "Second", draft_version: 1, live_version: null, visibility: "private" }),
  },
  edit_files: {
    ...{ scope: "write", least: "editor", again: { refuses: /newest is 3/ } },
    input: ({ site }) => ({
      ...{ site, base_version: 2, message: "greet" },
      changes: [{ path: "index.html", content: "<h1>Third</h1>" }],
    }),
    gives: () => ({ version: 3, live_version: 1, paths: ["index.html"] }),
  },
  write_data: {
    ...{ scope: "write", least: "editor", again: { refuses: /already/ } },
    input: ({ site }) => ({
      site,
      writes: [{ op: "create", collection: "stops", id: "zoo", data: { place: "Zoo" } }],
    }),
    gives: () => ({ written: [{ op: "create", collection: "stops", id: "zoo", rev: 2 }] }),
  },
  refresh_source: {
    ...{ scope: "write", least: "editor", again: { refuses: /too_many/ } },
    input: ({ site }) => ({ site, source: "weather" }),
    gives: () => ({ source: "weather", state: "ok" }),
  },
  get_upload_link: {
    ...{ scope: "write", least: "editor" },
    again: {
      repeats: "Only one of two links for a version can be used, and both end by themselves.",
    },
    input: ({ site }) => ({ site, base_version: 2, message: "folder" }),
    gives: () => ({ url: expect.stringMatching(/\/transfer\/[\w-]+$/) }),
  },
  publish_site: {
    ...{ scope: "publish", least: "editor", again: { refuses: /draft or live version changed/ } },
    input: ({ site }) => ({ site, version: 2, expected_draft: 2, expected_live: 1 }),
    gives: ({ slug }) => ({
      version: 2,
      visibility: "private",
      url: expect.stringContaining(slug),
    }),
  },
  trash_site: {
    ...{ scope: "publish", least: "owner", again: { refuses: /not_found/ } },
    input: ({ site }) => ({ site }),
    gives: ({ site }) => ({ id: site }),
  },
};

const siteJson = JSON.stringify({
  ...{ format: 1, name: "Prepared" },
  collections: {
    stops: { access: { read: "viewer", create: "editor", update: "editor", delete: "editor" } },
    weather: {},
  },
  sources: {
    weather: { url: "https://api.example.com/now", schedule: "0 * * * *", into: "weather" },
  },
});

/** A site of Ann, live at version 1 with version 2 as its draft, that Bob is a `role` of. */
async function prepare(role?: Role) {
  const world = await setup();
  world.ports.outbound = async () => Response.json({ degrees: 21 });
  const { sites, data } = world.context.services;
  const { id, slug } = await sites.create(ann, { name: "Prepared" });
  const files = ["site.json", "index.html", "app.js"].map((path) => ({
    path,
    content: path === "site.json" ? siteJson : "<h1>First</h1>",
  }));
  await sites.commit(ann, id, { baseVersion: 0, changes: files, message: "start" });
  await sites.publish(ann, id, 1);
  await sites.commit(ann, id, {
    ...{ baseVersion: 1, message: "second" },
    changes: [{ path: "app.js", content: "let second;" }],
  });
  const { manifest } = await sites.unchecked.version(id, 1);
  await data.write({ siteId: id, manifest, actor: ann, membership: "owner" }, [
    { op: "create", collection: "stops", id: "wall", data: { place: "Great Wall" } },
  ]);
  // Shared with somebody in any case, so that who may open it is the same in every run.
  await sites.share(ann, id, { principal: member(bob), role: role ?? "viewer" });
  if (!role) await sites.unshare(ann, id, member(bob));
  /** Every row there is. */
  const rows = () => rowsOf(world.ports.control, world.ports.siteData(id));
  return { ...world, project: { site: id, slug } satisfies Prepared, rows };
}

afterEach(() => vi.restoreAllMocks());

const TRACE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const roles = ["viewer", "editor", "owner"] as const;

describe.each(Object.entries(examples))("%s", (name, { scope, least, input, gives, again }) => {
  /** The preview reads by itself, whenever somebody looks at it. That is nothing an agent did. */
  const heard = (action: object) => (name === "load_preview" ? [] : [action]);
  const about = ({ site }: Prepared) => (input({ site, slug: "" }).site ? site : undefined);

  test.each(["legacy", "modern"] as const)(
    "gives what it promises to %s clients, and Agent Access hears once of what an agent did",
    async (era) => {
      const { connect, people, project } = await prepare("viewer");
      const { call } = await connect(ann, { era, trace: TRACE });
      const answer = await call(name, input(project));
      expect(answer).toMatchObject({ isError: false, data: gives(project) });
      expect(people.actions).toMatchObject(
        heard({
          ...{ action: name, outcome: "ok", trace: TRACE, ms: expect.any(Number) },
          ...{ person: ann.userId, organization: ann.identity.organizations[0]?.id },
          item: name === "create_site" ? answer.data.id : about(project),
        }),
      );
    },
  );

  test("needs its scope, and changes nothing without it", async () => {
    const { connect, people, project, rows } = await prepare();
    const others = (["read", "write", "publish"] as const).filter((each) => each !== scope);
    const { call } = await connect(ann, { scopes: others });
    const before = await rows();
    const answer = await call(name, input(project));
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("forbidden") });
    expect(answer.text).toContain(`"${scope}"`);
    expect(await rows()).toEqual(before);
    expect(people.actions).toMatchObject(heard({ action: name, outcome: "refused" }));
  });

  test("does what the role allows, and nothing more", async () => {
    for (const role of [undefined, ...roles]) {
      const { connect, people, project, rows } = await prepare(role);
      const { call } = await connect(bob);
      const before = await rows();
      const answer = await call(name, input(project));
      const enough =
        least === "anyone" || (role !== undefined && roles.indexOf(role) >= roles.indexOf(least));
      if (enough) expect(answer, `As ${role}`).toMatchObject({ isError: false });
      else {
        expect(await rows(), `As ${role}`).toEqual(before);
        if (name === "list_sites") expect(answer.data).toEqual({ sites: [] });
        else
          expect(answer, `As ${role}`).toMatchObject({
            isError: true,
            // Whoever cannot open a site does not learn that it exists.
            text: expect.stringMatching(role ? /not_found|forbidden/ : /not_found/),
          });
      }
      const refused = !enough && name !== "list_sites";
      expect(people.actions).toMatchObject(heard({ outcome: refused ? "refused" : "ok" }));
      // Nor does Agent Access hear that somebody named a site they cannot open.
      if (!role && about(project)) expect(people.actions[0]?.item).toBeUndefined();
    }
  });

  test("works for one organization only, and not after the connection ended", async () => {
    const { connect, people, project, rows } = await prepare();
    const other = people.organization("Other");
    people.join(ann.userId, other);
    const elsewhere = await connect(ann, { organization: other });
    const before = await rows();
    const answer = await elsewhere.call(name, input(project));
    if (name === "list_sites") expect(answer.data).toEqual({ sites: [] });
    else if (least !== "anyone") expect(answer).toMatchObject({ isError: true });
    if (least !== "anyone") expect(await rows()).toEqual(before);
    people.disallow(elsewhere.token);
    await expect(elsewhere.call(name, input(project))).rejects.toThrow();
  });

  test("is safe to send again", async () => {
    const { connect, project, rows } = await prepare();
    const { call } = await connect(ann);
    const before = await rows();
    await call(name, input(project));
    const once = await rows();
    const second = await call(name, input(project));
    const twice = await rows();
    if (again === "changes nothing") {
      expect(second.isError).toBe(false);
      expect(twice).toEqual(before);
    } else if ("refuses" in again) {
      expect(once).not.toEqual(before);
      expect(second).toMatchObject({ isError: true, text: expect.stringMatching(again.refuses) });
      expect(twice).toEqual(once);
    } else {
      expect(second.isError).toBe(false);
      expect(twice).not.toEqual(once);
    }
  });

  test("refuses input it does not know, and Agent Access hears of that too", async () => {
    const { connect, people, project, rows } = await prepare();
    const { call } = await connect(ann);
    const before = await rows();
    const answer = await call(name, { ...input(project), versoin: 1 });
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("versoin") });
    expect(await rows()).toEqual(before);
    expect(people.actions).toMatchObject(heard({ action: name, outcome: "refused" }));
  });

  test("says what is known after the server fails", async () => {
    const { connect, people, project, ports, rows } = await prepare();
    const { client, call } = await connect(ann);
    const hints = (await client.listTools()).tools.find((tool) => tool.name === name)?.annotations;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await rows();
    const { batch } = ports.control;
    ports.control.batch = async () => {
      throw new Error("disk full in /secret/place");
    };
    const answer = await call(name, input(project));
    ports.control.batch = batch;
    if (name === "get_guide") return expect(answer.isError).toBe(false);
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("internal") });
    expect(answer.text).not.toContain("disk full");
    expect(quiet).toHaveBeenCalled();
    expect(await rows()).toEqual(before);
    const outcome = hints?.readOnlyHint ? "failed" : "unconfirmed";
    expect(people.actions).toMatchObject(heard({ action: name, outcome }));
    expect(answer.meta?.kit?.unconfirmed ?? false).toBe(outcome === "unconfirmed");
  });
});
