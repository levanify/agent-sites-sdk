# Working on Agent Sites

```sh
npm install --global pnpm@10.11.1   # with the Node version in .node-version
pnpm install
pnpm dev       # http://localhost:8787, and prints an owner key
pnpm check     # the standard, lint, types and tests: run this before you finish. CI runs the same
pnpm format    # fixes the format
```

One test file: `pnpm vitest run packages/core/test/publish.test.ts`. The browser tests use Chrome; `CHROMIUM` names another one.

| After a change to | Also run |
| --- | --- |
| Storage or SQL | `pnpm --filter @agent-sites/node test:containers`, which needs Docker |
| Publishing, versions, trash or `packages/format` | `RUNS=1000 pnpm vitest run properties`, as CI does each night with more |
| The guide in `packages/core/src/mcp`, `packages/cli/plugin` or a version | `node scripts/build-plugin.ts`, and commit what it writes |
| `packages/client`, the preview or `vendor/` | `pnpm --filter @agent-sites/core build`, and commit what it writes |
| `infra/` | `infra/check.sh`, which needs Docker |

[`docs/design.md`](docs/design.md) says how it fits together. All behaviour is in `packages/core`; a folder in `targets/`
only stores bytes, runs SQL, sends requests and gives a tick.

## Where things go

<!-- map: made from standard.json by `node scripts/standard.mjs --write` -->

| Path | Kind | Holds |
| --- | --- | --- |
| `packages/format/src/` | data | site.json, its limits, and what a schema for documents may say |
| `packages/format/src/index.ts` | data | the format as others use it: site.json, limits, paths and the archive |
| `packages/client/src/` | pages | the browser library that every site can import |
| `packages/client/src/index.ts` | index | the built library as one text |
| `packages/client/src/generated/` | data | the built library, written by build.ts |
| `packages/client/build.ts` | script | builds the browser library |
| `packages/core/build.ts` | script | builds the preview and the share dialog |
| `packages/core/src/index.ts` | index | what a cloud needs to run Agent Sites |
| `packages/core/src/platform.ts` | start | puts the services together, and says what happens every minute |
| `packages/core/src/config.ts` | settings | settings that are the same on every cloud |
| `packages/core/src/contracts.ts` | data | the types of sites, data and sources, and what each service offers |
| `packages/core/src/errors.ts` | data | the refusals, with status, code and details |
| `packages/core/src/ports.ts` | data | what a cloud provides: databases, files, requests to outside, settings |
| `packages/core/src/actors.ts` | rules | who acts, as the services see them |
| `packages/core/src/who.ts` | data | people, agents and roles |
| `packages/core/src/library.ts` | data | work of a library, the disk or a store, as an Effect |
| `packages/core/src/stored.ts` | data | JSON in our own tables |
| `packages/core/src/page-data.ts` | actions | what a page can do with the documents of its site |
| `packages/core/src/search.ts` | rules | finding and replacing text in files |
| `packages/core/src/people.ts` | services | who somebody is and what they may do, from Agent Access |
| `packages/core/src/sessions.ts` | services | who may open a site that is not public |
| `packages/core/src/standing.ts` | services | whether somebody still belongs to an organization |
| `packages/core/src/ids.ts` | data | new IDs and hashes |
| `packages/core/src/time.ts` | data | the time, and waiting |
| `packages/core/src/log.ts` | services | what the log says of a failure |
| `packages/core/src/db/` | services | the tables, and database steps that hold or do not |
| `packages/core/src/data/` | services | documents of a site: rights, limits, queries and writes |
| `packages/core/src/data/access.ts` | rules | who may read and write a collection |
| `packages/core/src/sites/` | services | sites, versions, sharing, publishing, transfer and trash |
| `packages/core/src/sites/check.ts` | rules | what stops a version from being saved |
| `packages/core/src/sites/slug.ts` | rules | addresses of sites |
| `packages/core/src/sources/` | services | data that a site gets from outside on a schedule |
| `packages/core/src/sources/schedule.ts` | rules | when a source is due |
| `packages/core/src/sources/echo.ts` | rules | keeps secrets out of what a source answers |
| `packages/core/src/mcp/` | edge | the MCP endpoint |
| `packages/core/src/mcp/guide.ts` | data | the guide that agents read |
| `packages/core/src/mcp/starters.ts` | data | what a new site starts with |
| `packages/core/src/mcp/tool.ts` | actions | what all tools share |
| `packages/core/src/mcp/tools/` | actions | what an agent can do, one file for each subject |
| `packages/core/src/mcp/preview/` | pages | the preview of a site inside the chat |
| `packages/core/src/mcp/preview/shared.ts` | data | what the server and the preview tell each other |
| `packages/core/src/mcp/preview/generated/` | data | the built preview, written by build.ts |
| `packages/core/src/console/` | edge | the console: its pages and forms |
| `packages/core/src/console/styles.ts` | data | the style sheet of the console |
| `packages/core/src/console/generated/` | data | the share dialog of Agent Access, written by build.ts |
| `packages/core/src/http/` | edge | the addresses of sites, what their pages can call, and transfers |
| `packages/cli/build.ts` | script | builds the command line |
| `packages/cli/src/` | services | the disk, the server and what each command does |
| `packages/cli/src/cli.ts` | start | reads the command line and shows what came out |
| `packages/cli/src/settings.ts` | settings | what the environment says |
| `packages/cli/src/errors.ts` | data | failures, and the exit code of each |
| `packages/cli/src/commands.ts` | actions | what each command does |
| `packages/cli/src/contents.ts` | data | what a site holds, in memory |
| `packages/cli/src/json.ts` | rules | reading JSON of others |
| `packages/cli/src/names.ts` | rules | the files of a site by name and content |
| `packages/cli/src/checks.ts` | rules | what will not work once it is a site |
| `packages/cli/src/compare.ts` | rules | whether two archives hold the same |
| `packages/cli/src/conflicts.ts` | rules | what to say when a colleague was first |
| `packages/cli/src/convert.ts` | rules | makes a site from a page or a table |
| `targets/node/src/` | services | SQLite or Postgres, files, and requests to outside |
| `targets/node/src/postgres-query.ts` | rules | a statement as Postgres takes it |
| `targets/node/src/blobs/accounts.ts` | data | where files are kept, and as whom |
| `targets/node/src/http.ts` | edge | takes requests from the network |
| `targets/node/src/settings.ts` | settings | settings of the Node server |
| `targets/node/src/server.ts` | runtime | puts the Node server together |
| `targets/node/src/main.ts` | start | starts and stops the Node server |
| `targets/cloudflare/src/` | services | D1, Durable Objects and R2 |
| `targets/cloudflare/src/site-data.ts` | runtime | the Durable Object of a site |
| `targets/cloudflare/src/index.ts` | start | answers requests and the schedule on Cloudflare |
| `targets/cloudflare/dev.mjs` | script | runs the Worker on this computer |
| `examples/` | pages | sites to look at and to try |
| `scripts/` | script | checks and generators |
| `evals/` | script | what agents do with the tools |

| Kind | What it is | May import |
| --- | --- | --- |
| data | schemas, IDs and errors | data |
| pages | what runs in a browser | pages, client, rules, data |
| index | what a package shows to others: only export lines | what it shows |
| script | tools for the people and agents who work here | everything |
| start | starts the program and puts all services together | everything |
| settings | what the program is told from outside, read once with Config | settings, data |
| rules | product logic and calculations, as plain functions | rules, data |
| actions | one definition for each thing that an agent or a program can do | actions, services, rules, data |
| services | rights, transactions, jobs and calls to other systems | services, rules, data, settings |
| edge | MCP, HTTP and commands: takes a call and gives it to an action | edge, actions, data, settings, views, client |
| runtime | the one bridge between promises and Effect, and the public functions with promises | everything |

<!-- /map -->

| To change | Start in |
| --- | --- |
| Types, and what each service promises | `packages/core/src/contracts.ts`; what a server must supply is in `ports.ts` |
| Who may do what | `actors.ts` and `sites/access.ts` for sites, `data/access.ts` for documents |
| Versions, approvals and publishing | `sites/versions.ts`. Then the tables in `publish.test.ts` and the model in `properties.test.ts` |
| Something an agent can do | `mcp/tools/`, with `tool()`. Then an example in `tools.test.ts` and an entry in `catalogue.json` |
| What Agent Access is told of a call | `tool()` in `mcp/tool.ts`, through which every call passes, and `importSite` in `packages/core/src/http/index.ts` |
| The preview in a chat | `mcp/preview/view.ts` and `mcp/tools/preview.ts` |
| An address of the server | `http/` and `packages/core/src/http/index.ts`. Then an example in `endpoints.test.ts` and an entry in `catalogue.json` |
| A page or button of the console | `console/pages/`; what a button does is in `site-actions.ts` |
| A field of `site.json` | `packages/format/src/index.ts`, with a default, for every version stored before it existed |
| A table or column | A new step at the end of its list in `db/schema.ts` |
| A kind of activity, or an error code | `ActivityDetails` in `contracts.ts`, a class in `errors.ts` |
| How a store or a library is called | `attempt` and `certain` in `library.ts`, which turn its promise into an Effect |
| A command | `COMMANDS` in `packages/cli/src/cli.ts`, and an entry in `catalogue.json` |
| A cloud or a database | A folder in `targets/` that supplies `ports.ts` and runs `packages/core/test/conformance.ts` |
| A release | The version in every `package.json`, the plugin (see above), and what changed for users in `CHANGELOG.md` |

## Rules

| Rule | Enforced by |
| --- | --- |
| A package imports only what it may, and never the files of another package | `architecture.test.ts` |
| Each table is written by its owner, and only there | `architecture.test.ts` |
| `core`, `format` and `client` run in Workers and browsers: no `node:`, `Buffer` or `process` | Lint, on those folders |
| SQL gives the same on SQLite, Postgres, D1 and Durable Objects | `conformance.ts`, on every target. Postgres runs in the CI job `containers` |
| A shipped step of the database never changes, and an upgrade keeps every row | `migrations.test.ts` |
| Publishing needs the role, the scope `publish` and what was reviewed. Two at once cannot both win | `publish.test.ts`: every combination, and somebody else at work at every step |
| After any steps by anybody, only what was allowed has happened | `properties.test.ts` |
| Every tool needs its scope and role, stays in its organization, can be sent twice, and is reported once | The table in `tools.test.ts`, which does not compile without a new tool |
| Every address answers a stranger, an outsider and each role as it should | The table in `endpoints.test.ts`, which does not compile without a new entry of the catalogue |
| Released tools keep their names, inputs and contracts | `contract.test.ts`. If a change is meant, raise its `actionVersion` and run it with `UPDATE_CONTRACT=1` |
| Tools, addresses, exported functions, commands and panels are in `catalogue.json` with their tests | `catalogue.test.ts` and `endpoints.test.ts`; the standard looks for the titles |
| An address that a preview ever had still opens it | `preview.test.ts` |
| A purge leaves nothing of a site in any table | `sites-trash.test.ts` |
| The plugin is what the script writes, with the version of the command | `plugin.test.ts` |
| Files stay short, types stay strict, and nothing is silenced without a reason | `scripts/standard.mjs` |

These need judgment:

- When a test or a rule looks wrong, or after three tries that failed, stop and say so in the pull request. Do not change
  the check. `scripts/standard.mjs` and `guard.yml` are copies from agent-kit: change them there, for everyone.
- If a fix is needed on one cloud only, the contract in `ports.ts` is leaking. Fix it there.
- Services check who is asking. `sites.unchecked` asks nobody: use it only for a site that the caller has already opened.
- Who people are is Agent Access's. Never store an email address or decide by one, and never take a principal apart.
- What changes a table and its entry in the activity (`logged`) go in one batch, with `guard()` for what must still be true.
- Never log, report or keep in the activity: contents of documents, values of secrets, tokens.
- An expected failure is a `SiteError` that says what to do next: `return yield* refuse("not_found", "...")`. Anything else
  is a defect, a bug of ours: `Effect.die`. Whoever asked hears "Something went wrong", and never its text.
- Work whose failure must not stop the rest, such as one source or one site of the trash, goes through `contained` in `log.ts`.
- JSON from our own tables is read with `stored.ts`, all other JSON with `parseJson` and a Schema.
- On Cloudflare a request must never wait for work that another request began: that one may be cancelled
  (`requests.test.ts`). The client of Agent Access may share a question, because `waitUntil` keeps it going.
- `packages/client/src/client.ts` is `old` in `standard.json` and stays as it is: browsers load it without Effect.
  `packages/format/src/json.ts` is there until the standard allows its `JSON.parse`, which says where the mistake is.
- Validate where data enters: HTTP, MCP, archives. What our own code stored is trusted.
- What servers have stored keeps working. A new field of an archive is optional or has a default.
- A bug fix starts with a test that fails without it. Tests use a service, a request or a browser, not private functions.
- Comments say why, not what. No dead code and no options for later. Commits read `type(scope): subject`.
