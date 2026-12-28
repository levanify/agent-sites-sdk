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
        | MCP + OAuth or key                |              |
        v                                   v              v
   app origin: /mcp /oauth /transfer   app origin: console   {slug}.sites host: pages, /_sites/*
        \_______________________________|__________________/
                                  packages/core
                 auth | sites | data | sources | transfer
                                   ports
              control Sql | per-site Sql | Blobs | Outbound | tick
              /                                                  \
   targets/cloudflare                                      targets/node
   D1, a Durable Object per site, R2, Cron       SQLite or Postgres; disk, S3 or Azure Blob; timer
```

All behaviour lives in `packages/core`. A target only stores bytes, runs SQL, sends a request or
supplies a tick. `packages/core/test/conformance.ts` runs against every target.

Two database drivers, one set of SQL. `Sql.batch` is atomic and has no interactive transactions,
because D1 has none. Conditional writes use `guard()`, which makes the batch fail when a condition
does not hold.

The core is services that call each other through the interfaces in `contracts.ts`. Each asks for the
actor and checks permission itself, so the console, MCP and HTTP layers hold no rules of their own,
except who may open a site in a browser (`canOpen`).
What asks nobody is kept apart, in `sites.unchecked`.

Expected failures are `SiteError`s. The code decides the HTTP status everywhere: 413 `limit` for
something too large, 429 `too_many` for something too often.

## Upgrades

A server brings its databases up to date when it starts, by running the steps in `db/schema.ts` it has
not run yet. Steps are only ever added. Files, manifests, documents and exports are never rewritten,
so today's code reads what every earlier version stored. The tests hold a database and an export of
version 1 and put them through the current code.

## Versions and publishing

Every commit makes a new immutable version: a map from path to content hash, plus the parsed
manifest. A commit names the version it started from. If someone else committed first it fails with
`conflict` and the current version number, so two agents cannot overwrite each other silently.

The newest version is the draft, and only editors see it. Publishing points visitors at a version and
starts its sources, in one step; publishing an older one is a rollback. Data is not versioned and does
not roll back.

## Who can do what

People have a role on a site: owner, editor or viewer. A site is private, open to every member
of the server (`organization`), or public.

People who got in with the owner key, OpenID Connect or a sign-in link from the admin are members.
Someone whose account came from an invite to a site is a guest: they open the sites they were added
to and public ones, and cannot make sites, import them or invite others. A sign-in link from the
admin makes a guest a member. The admin can remove anyone, which ends all their access at once and
moves their sites to the admin's trash, private. The admin can restore them for 30 days.

Nobody is put on a site without agreeing: joining takes an invite that the person accepts. What an
agent reads on a site its person has not joined is marked as untrusted, errors included.

An agent acts for one person with a token that person granted. It never has more than that person's
role, narrowed by its scopes (`read`, `write`, `publish`) and, for API keys, a list of sites.

Some actions are for people only, in the console, whatever an agent's scopes: change visibility, add
people, enter a secret, approve an outside host, trash permanently. An agent that needs one gets an
error with a console link to pass on. An agent tricked by text on a page therefore cannot open a
site to the world or point a secret somewhere new.

Each collection has a rule for read, create, update and delete, from a closed list of five levels.
Missing means editors only. `describeAccess` turns them into sentences that `publish_site` returns
and the console shows.

### With Agent Access

Agent Access is one server that keeps people, organizations, groups and agents for several products. When
its settings are present, `auth/access.ts` answers the questions of `AuthService` from there, and
`services.accounts`, everything about accounts of our own, is null.

- An actor then has an `identity`, with the person's **principals**: `member:<org>:<person>`,
  `group:<id>`, `organization:<id>`, `invite:<id>`. `members.user_id` holds a principal, and a role is the
  strongest one of the rows that match. Principals are compared, never looked into.
- A site belongs to an organization. Its first owner is `member:<org>:<person>`, which stops matching when
  they leave, so the site stays behind with the organization.
- `visibility` is `public` when it is shared with everyone. `readRows` turns that into `private` while the
  organization forbids public sites, so every way in agrees. `organization` is not used.
- An admin of the organization has the role of owner without being on the site: `role` is `owner` and
  `membership` null. They manage and share it, but its pages and data stay closed to them until they share
  it with themselves, which the site's activity shows. Their agents get nothing from this.
- An agent works for one organization, chosen when it was let in, and sees what is shared with its person
  there.
- Colleagues are put on a site without being asked, and what their agents read there is not marked as
  untrusted. Somebody from outside the organization has to accept an invitation first.
- The last owner cannot be removed. The check is in the same batch as the change.
- Somebody from outside the organization does not see who else has the site.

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

### Domains

A site can also answer at domains that its owner connects. One is served only after its DNS shows a value made
for that site. That it points at this server would not be enough: somebody else may just be setting it up.
If another site later proves the same domain, that one gets it. A domain above the console's own address is
refused, because pages there could set cookies for the console. Drafts stay on the usual address. Signing in
goes through the console as always and comes back to the address it started from.

### Data API for pages

| Request                                           | Result                     |
| ------------------------------------------------- | -------------------------- |
| `GET /_sites/me`                                  | `{ signedIn, name, role }` |
| `GET /_sites/data/{collection}?q={Query as JSON}` | `Page`                     |
| `GET /_sites/data/{collection}/{id}`              | `Document`                 |
| `GET /_sites/data/{collection}?revision`          | `{ revision }`             |
| `GET /_sites/data?since={"stops":4}`              | `{ revisions }`            |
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
const stop = stops.watch({ orderBy: "time" }, (page) => render(page)); // while visible
```

`since` names collections and the revision the page knows of each. The answer comes as soon as one differs,
or after 25 seconds with nothing new, and says only the numbers; the page then lists again under the usual
rules. `client.js` keeps one such request open for all of a page's watches. Each one checks access anew, so
someone who lost it hears nothing more after 25 seconds. A request that waits is used, and not a stream or a
socket, because it passes every proxy and needs nothing new on any cloud. On Cloudflare the site's Durable
Object wakes those who wait. Servers that share Postgres look for each other's changes once a second, with
one query for all who wait.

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

## Webhooks

A site can tell another service when people or agents change a collection. `site.json` names the
collection, the changes and the address; the page has no part in it. Nothing is sent until the site's
owner allows the host, because an editor or an agent could otherwise send a site's data anywhere. The
address and headers may hold secrets, with the same binding to one host as for sources. Requests go through
the same checked connection as sources, and a redirect is a failure.

After a write, the server notes which documents changed, never their contents, and sends right away
without making the writer wait. Documents are read when they are sent, so one that was deleted meanwhile is
not sent. Changes that come while a request is under way go together in the next one, up to 100. A failure
is retried after a minute, then after twice as long each time up to a day. A change is given up after three
days, or when 10,000 newer ones wait. Delivery is at least once, and each change has a `key` that stays the
same. If the server dies in the moment between a write and its note, that change is never sent.

What the host itself writes, by refreshing a source or importing, is not announced. The `text` line that chat
services show holds only counts and names, because visitors write the documents.

## Copies of the data

Versions cover files, not documents. So once a day the tick looks at each site, compares the revisions of its
collections with those of the newest copy, and if they differ writes all documents into the blob store, in
parts of about 4 MB. Copies older than two weeks go, except the newest of them, which is how the data was
then. Bringing one back is an import with one difference: these documents never left the server, so they keep
their authors. What was there becomes a copy first.

A site that has copies but not one collection revision has lost its document database, since every write
leaves a revision for good. It is filled from the newest copy. That is what makes D1 and R2 a whole backup on
Cloudflare, where nobody can copy a Durable Object from outside.

## MCP

One stateless endpoint, `{app}/mcp`, serving protocol 2026-07-28 and older clients from the same URL.
OAuth 2.1 with client ID metadata documents and dynamic registration, or an API key as a bearer token.

| Tool                | Kind        | Does                                                                                |
| ------------------- | ----------- | ----------------------------------------------------------------------------------- |
| `get_guide`         | read        | How to build a site: format, client library, examples. For agents without the skill |
| `list_sites`        | read        | Sites this connection can open                                                      |
| `get_site`          | read        | Files, manifest, collections with counts, sources, webhooks, versions, URLs         |
| `read_files`        | read        | File contents from a version, with paging; or search text across files              |
| `preview_site`      | read        | Show a site inside the chat, for apps that support MCP Apps                         |
| `load_preview`      | read        | Files and data for that preview, which calls it by itself                           |
| `query_data`        | read        | Query one collection                                                                |
| `create_site`       | write       | New site from files, or from a starter                                              |
| `edit_files`        | write       | Patches, whole small files and deletions against `base_version`. Makes a draft      |
| `write_data`        | write       | Up to 100 creates, updates, upserts, deletes                                        |
| `refresh_source`    | write       | Fetch a source now                                                                  |
| `publish_site`      | publish     | Make a version live, or roll back                                                   |
| `get_upload_link`   | write       | One `curl` for a whole folder, so files do not pass through the model               |
| `get_download_link` | read        | The site as an archive, with data if asked                                          |
| `trash_site`        | destructive | Take down; the owner can restore it for 30 days                                     |

An option that a tool does not have is refused, not ignored, so an agent notices a misspelt one.

`preview_site` opens a view that carries the site's files and shows them in a sealed frame, without cookies
and without a way to the network. Data comes through the person's own connection, so it obeys the same rules,
and the preview cannot change any. Scripts are joined into the page because chat apps block outside
addresses. For the same reason anything from another server is missing there.

Agents' data tools use the draft manifest, so an agent can fill a collection before publishing.

## Console

Server-rendered pages on the app origin: sites; one site (open, share, versions, data, sources,
webhooks and secrets, outside hosts, activity); connections and API keys; people; "connect an agent" with
instructions for each. Every form post is same-origin checked.

## What version 1 leaves out

Agent-written server code, several organizations on one
server without Agent Access, billing, SAML and SCIM, malware scanning of public sites.
A hosted service for the public needs organizations and abuse handling first.
