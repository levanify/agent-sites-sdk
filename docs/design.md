# Design

Version 1. What it is, how it fits together, and the rules every part follows.

## The idea

Claude artifacts, ChatGPT Sites and Manus each host sites their own way. You can usually copy the
code out. What cannot leave is the live site: its data, who may open it, its schedule, and the right
for another agent to edit it.

Agent Sites is a small server that holds sites on neutral ground. Any agent that speaks MCP can
create, read and edit a site it has been given access to. The site, with its data and history, can
move between servers, and a server can run on Cloudflare, AWS, Azure or one Docker container.

## What a site is

A folder of static files with a `site.json` at the root. `site.json` declares:

- **collections** of JSON documents the page can read and write, each with access rules;
- **sources**, data the host fetches on a schedule and stores in a collection;
- **hosts**, other servers the page wants to load things from.

There is no server code in a site. This is deliberate. It removes the need to sandbox programs
written by agents, which no two clouds do alike, and it keeps idle sites free. The cost: secret
business logic, server rendering and inbound webhooks are not possible in version 1.

The format is defined in `packages/format`. Limits are part of the format, so a site that fits one
server fits all.

## Pieces

```
 Claude, Codex, Antigravity, ...         people in a browser
        | MCP + token or key                |              |
        v                                   v              v
   app origin: /mcp /transfer          app origin: console   {slug}.sites host: pages, /_sites/*
        \_______________________________|__________________/
                                  packages/core
                    sites | data | sources | transfer
                    people                    ports
              control Sql | per-site Sql | Blobs | Outbound | tick
              /                                                  \
   targets/cloudflare                                      targets/node
   D1, a Durable Object per site, R2, Cron       SQLite or Postgres; disk, S3 or Azure Blob; timer
```

`people` is the client of Agent Access. It answers who a request comes from. Behind it is an Agent Access
server, an app of your own, or one owner key; the core cannot tell and does not ask, except to hide
sharing when there is only one person.

All behaviour lives in `packages/core`. A target only stores bytes, runs SQL, sends a request or
supplies a tick. `packages/core/test/conformance.ts` runs against every target.

Two database drivers, one set of SQL. `Sql.batch` is atomic and has no interactive transactions,
because D1 has none. Conditional writes use `guard()`, which makes the batch fail when a condition
does not hold.

The core is services that call each other through the interfaces in `contracts.ts`. Each asks for the
actor and checks permission itself, so the console, MCP and HTTP layers hold no rules of their own.
What asks nobody is kept apart, in `sites.unchecked`.

All of it is written with [Effect](https://effect.website). A service is a `Context.Service` that a layer
makes, and `platform.ts` puts the layers together. A target gives the ports as layers and runs `handle` for
each request and `tick` once a minute. On Node the program stops with its scope: it takes no new requests,
finishes those under way and the tick, sends what is still to be reported, and closes the database. A Worker
is never told to stop, so its scope stays open.

Expected failures are `SiteError`s, one class for each code, and are in the type of what can fail with them.
The code decides the HTTP status everywhere: 413 `limit` for something too large, 429 `too_many` for
something too often. Everything else is a defect: it is logged by its name and place, and answered with 500.

## Upgrades

A server brings its databases up to date when it starts, by running the steps in `db/schema.ts` it has
not run yet. Steps are only ever added. Files, manifests, documents and exports are never rewritten,
so today's code reads what every earlier version stored.

## Versions and publishing

Every commit makes a new immutable version: a map from path to content hash, plus the parsed
manifest. A commit names the version it started from. If someone else committed first it fails with
`conflict` and the current version number, so two agents cannot overwrite each other silently.

The newest version is the draft, and only editors see it. Publishing points visitors at a version and
starts its sources, in one step; publishing an older one is a rollback. Data is not versioned and does
not roll back.

## Who can do what

Agent Access keeps the people, groups, organizations, agents and keys, and tells the server who somebody
is and which **principals** they have: texts such as a person, a group or a whole organization. The server
keeps **shares**: this site, that principal, this role. It stores ids, and names only where history shows
them. It has no accounts, no invitations and no tokens of its own.

A role on a site is owner, editor or viewer. `roleIn` in `actors.ts` is the one place that works it out.
A site belongs to an organization, or to one person alone.

There is one place to share, for the project and for its published pages:

| Shared with | They can |
| --- | --- |
| Somebody as owner | Everything below, share it, change its address, trash and restore it |
| Somebody as editor | Change files and data, see drafts, publish |
| Somebody as viewer, or everybody in the organization | Open the published pages, and see the site in their list |
| Everyone on the internet | Open the published pages, without signing in |

"Everyone" can only view, and never opens the project itself: in the console and for agents such a site does
not exist unless it is also shared with them. Whether the organization allows public sites is asked each
time one is opened, not only when it is shared. Forbidding it closes those that were open.

What was learned about a person is used for a minute. After that a removal reaches the console, the
sites that are open in a browser, and the person's agents. A session on a site and a link to upload or
download therefore store who made them, and ask again each time they are used.

An agent acts for one person, in one organization, with a token or key from Agent Access. It never has more
than that person's role there, narrowed by its scopes (`read`, `write`, `publish`). It sees nothing
of the person's other organizations or of what is theirs alone, and neither does a link that it makes for
a shell.

Some actions are for people only, in the console, whatever an agent's scopes: share a site, open it
to everyone, enter a secret, approve an outside host, trash permanently. An agent that needs one gets an
error with a console link to pass on. An agent tricked by text on a page therefore cannot open a
site to the world or point a secret somewhere new.

Each collection has a rule for read, create, update and delete, from a closed list of five levels.
Missing means editors only. `describeAccess` turns them into sentences that `publish_site` returns
and the console shows.

## Text written by strangers

A visitor can type into a public site, and an agent may read it later while holding other tools.
Every document records who last wrote it, and whether any part of it may still come from a visitor
or an outside service. That mark survives edits by members and agents, exports and imports; only
rewriting the whole document clears it. MCP results put marked documents in a separate block,
labelled as untrusted content to be treated as data. This lowers the risk; it does
not remove it. The people-only actions above are what limit the damage.

## Serving sites

- One origin per site: `{slug}.{sitesHost}`. The draft is at `{slug}--draft.{sitesHost}` and needs an
  editor. Slugs cannot contain `--`.
- A private site sends the visitor to `{app}/open/{slug}?return=…`, where the console session is
  checked. The visitor comes back to `/_sites/session?code=…&return=…` with a one-use code, which becomes a
  `__Host-` cookie on the site's own origin (plain `site_session` over http in development). The
  console cookie never reaches a site. `return` is a path, never a full URL.
- Everything under `/_sites/` belongs to the host: `client.js`, `me`, `data`, `session`, `signin`,
  `signout`.
- Content-Security-Policy: everything `'self'`, inline scripts and styles allowed, plus `data:` and
  `blob:` images, plus approved hosts. `frame-ancestors 'self'`, `form-action 'self'`,
  `object-src 'none'`, `base-uri 'self'`. `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  strict-origin-when-cross-origin`. No service workers: a request with `Service-Worker: script` gets 403.
- Not found: `/a` tries `a`, `a.html`, `a/index.html`, then the manifest's `fallback`, then 404.
- Pages are `no-cache` with an ETag from the content hash. Private responses are `private`.
- Writes from a page need JSON, a same-origin `Origin` header, and pass the collection's rules.
- Public and organization pages carry a small "Report" link target at `/_sites/report`, which records
  an activity entry the server admin sees.

### Data API for pages

| Request                                           | Result                     |
| ------------------------------------------------- | -------------------------- |
| `GET /_sites/me`                                  | `{ signedIn, name, role }` |
| `GET /_sites/data/{collection}?q={Query as JSON}` | `Page`                     |
| `GET /_sites/data/{collection}/{id}`              | `Document`                 |
| `GET /_sites/data/{collection}?revision`          | `{ revision }`             |
| `POST /_sites/data` `{ writes: Write[] }`         | `{ documents }`            |

Errors are `{ error: { code, message, ...details } }`. In documents sent to pages, `by` holds only
`origin` and `label`, and a member's label is hidden from readers below viewer.

Pages use `/_sites/client.js`:

```js
import { collection, me } from "/_sites/client.js";
const stops = collection("stops");
const page = await stops.list({ where: { day: 2 }, orderBy: "time" }); // { documents, nextCursor, total }
await stops.create({ day: 2, title: "Summer Palace" });
await stops.update(id, { done: true }, { rev });
await stops.remove(id);
const stop = stops.watch({ orderBy: "time" }, (page) => render(page)); // polls while visible
```

## Sources

The host fetches each source on its cron schedule and stores the result in a collection. Requests
are GET over https to public addresses only. The fetcher refuses private, loopback, link-local and
metadata addresses after resolving the name, connects to the address it checked, and follows at most
three redirects, checking each. A redirect to another host drops all secret headers. Size, time and row limits are in
the format. Pages and agents see the outcome but never a header value.

A secret belongs to one site and one host. A source on any other host that refers to it fails.
Secrets are encrypted with AES-256-GCM under a key derived from the master key, with the site id and
name as associated data. Nothing can read one back.

A refresh is claimed with a lease. If a server dies midway, another picks it up after the lease ends.
Runs are therefore at least once; storing the same result twice is harmless.

## MCP

One stateless endpoint, `{app}/mcp`, serving protocol 2026-07-28 and older clients from the same URL.
Signing in is OAuth 2.1 at Agent Access, which `/.well-known/oauth-protected-resource` points to. A key from
there works as a bearer token too.

| Tool                | Kind        | Does                                                                                |
| ------------------- | ----------- | ----------------------------------------------------------------------------------- |
| `get_guide`         | read        | How to build a site: format, client library, examples. For agents without the skill |
| `preview_site`      | read        | Show a version in an MCP App, with a link for text clients                           |
| `load_preview`      | read        | App callback for authorized files and data                                         |
| `list_sites`        | read        | Sites this connection can open, or those with some words in their name              |
| `get_site`          | read        | Files, manifest, collections with counts, sources, versions, URLs                   |
| `read_files`        | read        | File contents from a version, with paging; or search text across files              |
| `query_data`        | read        | Query one collection                                                                |
| `create_site`       | write       | New site from files, or from a starter                                              |
| `edit_files`        | write       | Patches, whole small files and deletions against `base_version`. Makes a draft      |
| `write_data`        | write       | Up to 100 creates, updates, upserts, deletes                                        |
| `refresh_source`    | write       | Fetch a source now                                                                  |
| `publish_site`      | publish     | Make a version live, or roll back                                                   |
| `get_upload_link`   | write       | One `curl` for a whole folder, so files do not pass through the model               |
| `get_download_link` | read        | The site as an archive, with data if asked                                          |
| `trash_site`        | destructive | Take down; the owner can restore it for 30 days                                     |

Every call of an agent passes `tool()` in `mcp/tool.ts` and is reported to Agent Access from there, once: the name
of the tool, how it ended and the id of the site, and never what somebody wrote. An import over HTTP is reported
as `import_site`. What the preview reads by itself is not.

An option that a tool does not have is refused, not ignored, so an agent notices a misspelt one.

Agents' data tools use the draft manifest, so an agent can fill a collection before publishing.

## Console

Server-rendered pages on the app origin: sites; one site (open, share, versions, data, sources and
secrets, outside hosts, activity); "Agents", with instructions for each. The share dialog is the one
from the client of Agent Access. Its page there, for people, groups and connections, is a link away. Every
form post is same-origin checked.

## What version 1 leaves out

Agent-written server code, custom domains, live push (pages poll), billing, malware
scanning of public sites, webhooks. A hosted service for the public needs abuse handling first.
