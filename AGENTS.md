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
| A kind of activity, or an error code | `ActivityDetails` in `contracts.ts`, `STATUS` in `errors.ts` |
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
- An expected failure is a `SiteError` that says what to do next. Any other exception is a bug, and its text is not shown.
- Validate where data enters: HTTP, MCP, archives. What our own code stored is trusted.
- What servers have stored keeps working. A new field of an archive is optional or has a default.
- A bug fix starts with a test that fails without it. Tests use a service, a request or a browser, not private functions.
- Comments say why, not what. No dead code and no options for later. Commits read `type(scope): subject`.
