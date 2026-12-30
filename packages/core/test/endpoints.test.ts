/**
 * Every address that answers over HTTP, tried by everybody who could ask, on the real services.
 * Who is refused changes nothing. MCP has its own table in `tools.test.ts`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import catalogue from "../../../catalogue.json" with { type: "json" };
import { createPlatform } from "../src/platform.ts";
import { Browser } from "./http-support.ts";
import { acme, agentOf, ann, bob, eve, gus, manifest, member, setup } from "./sites-support.ts";
import { rowsOf, testConfig } from "./support.ts";

const APP = testConfig.appOrigin;
const PEOPLE = { stranger: null, outsider: gus, viewer: bob, editor: eve, owner: ann } as const;
type Who = keyof typeof PEOPLE;
const EVERYBODY = Object.keys(PEOPLE) as Who[];

/** Two sites of Ann, live and with a newer draft. Bob may view both, and Eve may edit them. */
async function world() {
  const real = await setup();
  const { ports, people, context, sites, transfer } = real;
  ports.outbound = async () => Response.json({ degrees: 21 });
  const { fetch } = createPlatform(ports, testConfig, people);
  const add = async (name: string, read: string) => {
    const { id } = await sites.create(ann, { name });
    const json = manifest({
      name,
      collections: { notes: { access: { read, create: read } }, weather: {} },
      hosts: ["maps.example.org", "old.example.org"],
      sources: {
        weather: { url: "https://api.example.org/", schedule: "0 * * * *", into: "weather" },
      },
    });
    const files = [
      { path: "site.json", content: json },
      { path: "index.html", content: `<h1>${name}, live</h1>` },
    ];
    await sites.commit(ann, id, { baseVersion: 0, changes: files, message: "start" });
    await sites.publish(ann, id, 1);
    const draft = [{ path: "index.html", content: `<h1>${name}, draft</h1>` }];
    await sites.commit(ann, id, { baseVersion: 1, changes: draft, message: "second" });
    await sites.share(ann, id, { principal: member(bob), role: "viewer" });
    await sites.share(ann, id, { principal: member(eve), role: "editor" });
    const { manifest: rules } = await sites.unchecked.version(id, 1);
    await context.services.data.write(
      { siteId: id, manifest: rules, actor: ann, membership: "owner" },
      [{ op: "create", collection: "notes", id: "first", data: { text: "Hello" } }],
    );
    return id;
  };
  const id = await add("Trip", "viewer");
  const fair = await add("Fair", "anyone");
  await sites.share(ann, fair, { principal: "everyone", role: "viewer" });
  await sites.setHostApproval(ann, id, "old.example.org", true);
  await context.services.sources.setSecret(ann, id, {
    ...{ name: "OLD_KEY", host: "api.example.org", value: "a-long-enough-value" },
  });
  const trashed = await add("Old", "viewer");
  await sites.trash(ann, trashed);

  const tokenOf = ({ url }: { url: string }) => url.split("/").at(-1) ?? "";
  const up = { baseVersion: 2, mode: "merge", message: "folder" } as const;
  const upload = tokenOf(await transfer.createUpload(agentOf(ann), id, up));
  const download = tokenOf(await transfer.createDownload(ann, id, { includeData: true }));
  const archive = await (await transfer.sendDownload(download)).arrayBuffer();
  const key = people.allow(ann.userId, { scopes: ["read", "write", "publish"] });

  /** Their browser, signed in at the console and, where they may, at the site of `url`. */
  const as = async (who: Who, url: string) => {
    const browser = new Browser({ app: { fetch }, config: testConfig });
    const person = PEOPLE[who];
    if (!person) return browser;
    browser.signInToConsole(people.signIn(person.userId));
    const { origin } = new URL(url);
    if (origin !== APP) await browser.open(`${origin}/_sites/signin?return=/`);
    return browser;
  };
  const rows = async () => {
    const all = await rowsOf(ports.control, ports.siteData(id));
    // Sessions and counts of requests are not what a site is.
    const { site_sessions, write_limits, ...rest } = all;
    return rest;
  };
  return { ...real, as, rows, id, fair, trashed, upload, download, archive, key };
}

type World = Awaited<ReturnType<typeof world>>;
interface Example {
  at: (world: World) => string;
  send?: (world: World) => RequestInit;
  /** What each of `PEOPLE` gets. 303 sends to sign in, or back to the page with a message. */
  answers: [stranger: number, outsider: number, viewer: number, editor: number, owner: number];
  /** For whom it changes something, and what is stored then. Everybody else changes nothing at all. */
  changes?: { by: Who[]; adds: RegExp };
  shows?: RegExp;
}

const all = (status: number): Example["answers"] => [status, status, status, status, status];
const SITE = "http://trip.localhost:8787";
const FAIR = "http://fair.localhost:8787";
const form = (fields: Record<string, string>, origin = APP) => ({
  ...{ method: "POST", headers: { origin }, body: new URLSearchParams(fields) },
});
const json = (method: string, body: unknown, origin = APP) => ({
  method,
  headers: { origin, "content-type": "application/json" },
  body: JSON.stringify(body),
});
/** What a button on the page of a site sends. Editors and the owner see most of them. */
const button = (
  fields: Record<string, string>,
  answers: Example["answers"],
  adds?: RegExp,
): Example => ({
  at: ({ id }) => `${APP}/sites/${id}`,
  send: () => form(fields),
  answers,
  ...(adds && {
    changes: { by: EVERYBODY.filter((_, index) => answers[index] === 303 && index > 0), adds },
  }),
});
const editors: Example["answers"] = [303, 404, 404, 303, 303];
const owners: Example["answers"] = [303, 404, 404, 404, 303];

/** Answered by the client of Agent Access. `targets/node` tests them with the real one. */
const BY_AGENT_ACCESS = ["GET /.well-known/oauth-protected-resource/mcp", "/access/*"] as const;
type Ours = Exclude<keyof typeof catalogue.endpoints, (typeof BY_AGENT_ACCESS)[number]>;

const examples: Record<Ours, Example> = {
  "GET /healthz": { at: () => `${APP}/healthz`, answers: all(200), shows: /^ok/ },
  "POST /mcp": {
    at: () => `${APP}/mcp`,
    // A person's cookie is no agent's key.
    send: () => json("POST", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
    answers: all(401),
  },
  "OPTIONS /mcp": {
    at: () => `${APP}/mcp`,
    send: () => ({
      method: "OPTIONS",
      headers: { origin: "https://agent.example", "access-control-request-method": "POST" },
    }),
    answers: all(204),
  },
  // Whoever has the link may use it, once or until it ends.
  "GET /transfer/:token": {
    at: ({ download }) => `${APP}/transfer/${download}`,
    answers: all(200),
  },
  "PUT /transfer/:token": {
    at: ({ upload }) => `${APP}/transfer/${upload}`,
    send: ({ archive }) => ({ method: "PUT", body: archive }),
    answers: all(200),
    changes: { by: EVERYBODY, adds: /version\.committed.*"version\\?":3/ },
    shows: /"version":3/,
  },
  "POST /transfer/:token": {
    at: ({ upload }) => `${APP}/transfer/${upload}`,
    send: ({ archive }) => ({ method: "POST", body: archive }),
    answers: all(200),
    changes: { by: EVERYBODY, adds: /version\.committed.*"version\\?":3/ },
    shows: /"version":3/,
  },
  "POST /transfer/import": {
    at: () => `${APP}/transfer/import?name=Copy`,
    send: ({ archive, key }) => ({
      ...{ method: "POST", body: archive, headers: { authorization: `Bearer ${key}` } },
    }),
    answers: all(201),
    changes: { by: EVERYBODY, adds: /site\.imported/ },
    shows: /"name":"Copy"/,
  },
  "GET /open/:site": {
    at: ({ id }) => `${APP}/open/${id}?state=s1`,
    answers: [303, 404, 303, 303, 303],
  },
  "POST /open/:site": {
    at: ({ fair }) => `${APP}/open/${fair}?state=s1`,
    send: () => form({}),
    answers: all(303),
  },
  "GET /sites/:id/sharing": {
    at: ({ id }) => `${APP}/sites/${id}/sharing`,
    answers: [401, 404, 200, 200, 200],
  },
  "POST /sites/:id/sharing": {
    at: ({ id }) => `${APP}/sites/${id}/sharing`,
    send: () => json("POST", { principal: `organization:${acme}`, role: "viewer" }),
    answers: [401, 404, 403, 403, 200],
    changes: { by: ["owner"], adds: /sharing\.changed.*viewer/ },
  },
  "DELETE /sites/:id/sharing": {
    at: ({ id }) => `${APP}/sites/${id}/sharing`,
    send: () => json("DELETE", { principal: member(bob) }),
    answers: [401, 404, 403, 403, 200],
    changes: { by: ["owner"], adds: /sharing\.changed.*null/ },
  },
  "GET /": { at: () => `${APP}/`, answers: all(200) },
  "GET /share.js": { at: () => `${APP}/share.js`, answers: all(200) },
  "GET /connect": { at: () => `${APP}/connect`, answers: [303, 200, 200, 200, 200] },
  "GET /reports": { at: () => `${APP}/reports`, answers: [303, 403, 403, 403, 200] },
  "GET /trash": {
    at: () => `${APP}/trash`,
    answers: [303, 200, 200, 200, 200],
  },
  "POST /trash": {
    at: () => `${APP}/trash`,
    send: ({ trashed }) => form({ site: trashed }),
    answers: owners,
    changes: { by: ["owner"], adds: /site\.restored/ },
  },
  "GET /import": { at: () => `${APP}/import`, answers: [303, 200, 200, 200, 200] },
  "POST /import": {
    at: () => `${APP}/import`,
    send: ({ archive }) => {
      const body = new FormData();
      body.set("archive", new File([archive], "site.tar.gz"));
      return { method: "POST", headers: { origin: APP }, body };
    },
    answers: all(303),
    changes: { by: ["outsider", "viewer", "editor", "owner"], adds: /site\.imported/ },
  },
  "GET /sites/:id": {
    at: ({ id }) => `${APP}/sites/${id}`,
    answers: [303, 404, 200, 200, 200],
  },
  "GET /sites/:id/data/:collection": {
    at: ({ id }) => `${APP}/sites/${id}/data/notes`,
    answers: [303, 404, 404, 200, 200],
  },
  "POST /sites/:id do=approve-agent": button(
    { do: "approve-agent", version: "2", live: "1", address: SITE },
    editors,
    /version\.approved/,
  ),
  "POST /sites/:id do=publish": button(
    { do: "publish", version: "2", draft: "2", live: "1" },
    editors,
    /version\.published.*"version\\?":2/,
  ),
  "POST /sites/:id do=open": button({ do: "open" }, owners, /sharing\.changed.*everyone/),
  "POST /sites/:id do=close": {
    ...button({ do: "close" }, owners, /sharing\.changed.*everyone.*null/),
    at: ({ fair }) => `${APP}/sites/${fair}`,
  },
  "POST /sites/:id do=allow-host": button(
    { do: "allow-host", host: "maps.example.org" },
    owners,
    /host\.approved.*maps/,
  ),
  "POST /sites/:id do=remove-host": button(
    { do: "remove-host", host: "old.example.org" },
    owners,
    /host\.withdrawn.*old/,
  ),
  "POST /sites/:id do=refresh": button(
    { do: "refresh", source: "weather" },
    editors,
    /source\.refreshed.*ok/,
  ),
  "POST /sites/:id do=secret": button(
    { do: "secret", name: "API_KEY", host: "api.example.org", value: "another-long-value" },
    owners,
    /secret\.saved.*API_KEY/,
  ),
  "POST /sites/:id do=delete-secret": button(
    { do: "delete-secret", name: "OLD_KEY" },
    owners,
    /secret\.deleted.*OLD_KEY/,
  ),
  "POST /sites/:id do=rename": button(
    { do: "rename", name: "Journey" },
    editors,
    /site\.renamed.*Journey/,
  ),
  "POST /sites/:id do=trash": button({ do: "trash" }, owners, /site\.trashed/),
  "POST /sites/:id do=download": button(
    { do: "download" },
    [303, 404, 303, 303, 303],
    /"download"/,
  ),

  "GET site /_sites/client.js": {
    at: () => `${SITE}/_sites/client.js`,
    answers: all(200),
    shows: /collection/,
  },
  "GET site /_sites/signin": { at: () => `${SITE}/_sites/signin`, answers: all(303) },
  // Only with a code from the console, which `http.test.ts` has.
  "GET site /_sites/session": {
    at: () => `${SITE}/_sites/session?code=made-up&state=made-up`,
    answers: all(400),
  },
  "POST site /_sites/signout": {
    at: () => `${SITE}/_sites/signout`,
    send: () => form({}, SITE),
    answers: all(200),
  },
  "GET site /_sites/report": { at: () => `${FAIR}/_sites/report?path=/`, answers: all(200) },
  "POST site /_sites/report": {
    at: () => `${FAIR}/_sites/report?path=/`,
    send: () => form({ reason: "It lies" }, FAIR),
    answers: all(200),
    changes: { by: EVERYBODY, adds: /reported.*It lies/ },
  },
  "GET site /_sites/me": {
    at: () => `${SITE}/_sites/me`,
    answers: [401, 401, 200, 200, 200],
    shows: /"signedIn":true/,
  },
  "POST site /_sites/data": {
    at: () => `${SITE}/_sites/data`,
    send: () =>
      json("POST", { writes: [{ op: "create", collection: "notes", data: { text: "Hi" } }] }, SITE),
    answers: [401, 401, 200, 200, 200],
    changes: { by: ["viewer", "editor", "owner"], adds: /"Hi/ },
  },
  "GET site /_sites/data/:collection": {
    at: () => `${SITE}/_sites/data/notes`,
    answers: [401, 401, 200, 200, 200],
    shows: /"text":"Hello"/,
  },
  "GET site /_sites/data/:collection/:id": {
    at: () => `${SITE}/_sites/data/notes/first`,
    answers: [401, 401, 200, 200, 200],
    shows: /"text":"Hello"/,
  },
  "GET site /:file": {
    at: () => `${SITE}/`,
    answers: [303, 303, 200, 200, 200],
    shows: /Trip, live/,
  },
  "GET draft /:file": {
    at: () => `http://trip--draft.localhost:8787/`,
    answers: [303, 303, 303, 200, 200],
    shows: /Trip, draft/,
  },
};

let shared: World | undefined;
/** Made once more only after something changed it. */
const untouched = async () => {
  shared ??= await world();
  return shared;
};

type Rows = Awaited<ReturnType<World["rows"]>>;
/** Rows that are there now and were not before, as text. */
const added = (before: Rows, after: Rows) =>
  Object.entries(after)
    .flatMap(([table, rows]) => {
      const known = new Set(before[table]?.map((row) => JSON.stringify(row)));
      return rows.map((row) => JSON.stringify(row)).filter((row) => !known.has(row));
    })
    .join("\n");

test.each(Object.entries(examples))(
  "%s answers everybody as their role says, and who is refused changes nothing",
  async (_, example) => {
    const got: number[] = [];
    const changed: Who[] = [];
    const { by = [], adds = /^$/ } = example.changes ?? {};
    for (const who of EVERYBODY) {
      const here = await untouched();
      const url = example.at(here);
      const browser = await here.as(who, url);
      const before = await here.rows();
      const response = await browser.once(url, example.send?.(here));
      const text = await response.text();
      got.push(response.status);
      const after = await here.rows();
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        changed.push(who);
        shared = undefined;
        expect(added(before, after)).toMatch(adds);
      }
      if (example.shows && response.status < 300) expect(text).toMatch(example.shows);
      if (response.status >= 400) expect(text).not.toMatch(/Trip|Hello/);
    }
    expect({ answers: got, changed }).toEqual({
      answers: example.answers,
      changed: by,
    });
  },
);

test("no address answers a method that is not in the catalogue", async () => {
  const methods = new Map<string, string[]>();
  for (const name of Object.keys(examples)) {
    const [method = "", ...path] = name.replace(/ do=.*/, "").split(" ");
    methods.set(path.join(" "), [...(methods.get(path.join(" ")) ?? []), method]);
  }
  // These two are the same for everybody and whatever is asked.
  methods.delete("/healthz");
  methods.delete("/share.js");
  const here = await untouched();
  const before = await here.rows();
  for (const [name, { at }] of Object.entries(examples)) {
    const offered = methods.get(name.replace(/^\w+ | do=.*/g, ""));
    for (const method of offered ? ["GET", "POST", "PUT", "PATCH", "DELETE"] : [])
      if (!offered?.includes(method)) {
        const url = at(here);
        const init = { method, headers: { origin: new URL(url).origin } };
        const browser = await here.as("owner", url);
        const { status } = await browser.once(url, {
          ...init,
          ...(method !== "GET" && { body: "" }),
        });
        expect({ name, method, refused: status >= 400 }).toEqual({ name, method, refused: true });
      }
  }
  expect(await here.rows()).toEqual(before);
});

test("the catalogue has every address that the code answers", () => {
  const code = (path: string) =>
    readFileSync(fileURLToPath(new URL(`../src/${path}`, import.meta.url)), "utf8");
  const routers = ["http/index.ts", "http/site.ts", "http/site-data.ts", "console/index.tsx"];
  const found = routers.flatMap((path) => {
    const text = code(path).replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    const quoted = [...text.matchAll(/["`](\/[\w./-]*)["`]/g)].map(([, at = ""]) => at);
    const patterns = [...text.matchAll(/\/\^((?:\\\/|\\\.|[\w-])+)/g)].map(([, at = ""]) =>
      at.replaceAll("\\", ""),
    );
    return [...quoted, ...patterns].filter((at) => at.startsWith("/"));
  });
  const known = [...BY_AGENT_ACCESS, ...Object.keys(examples)].map((name) =>
    name.replace(/^\w+ (site |draft )?/, ""),
  );
  expect(found.length).toBeGreaterThan(20);
  expect(found.filter((at) => !known.some((path) => path.startsWith(at)))).toEqual([]);

  const buttons = [...code("console/pages/site-actions.ts").matchAll(/case "([\w-]+)"/g)];
  const listed = Object.keys(examples).flatMap((name) => / do=(.*)/.exec(name)?.[1] ?? []);
  expect(buttons.map(([, action]) => action).sort()).toEqual(listed.sort());
});
