# Contributing

Fixes and small improvements are welcome as pull requests. For a new feature, or any change to the
site format, open an issue first: the format has to mean the same on every server.

## Set up

Node 26 or later and pnpm (`npm install --global pnpm@10.11.1`). Docker is needed only for the tests against Postgres, S3 and Azure
storage, and for the infrastructure modules.

```sh
pnpm install
pnpm dev      # http://localhost:8787
pnpm check    # lint, types and tests: run this before you push
```

| If you change | Also run |
| --- | --- |
| Storage or SQL | `pnpm --filter @agent-sites/node test:containers` |
| `packages/cli/plugin` or the guide in `packages/core/src/mcp` | `node scripts/build-plugin.ts`, and commit what it writes |
| `infra` | `infra/check.sh` |
| The version of `@agent-access/client` in `vendor` | `pnpm --filter @agent-sites/core build`, for its share dialog, and commit what it writes |

Read [`docs/design.md`](docs/design.md) for how it fits together and [`AGENTS.md`](AGENTS.md) for the
rules of the code. They apply to people and agents alike. In short: behaviour goes in
`packages/core`, the same SQL runs on SQLite and Postgres, and tests check what a user can see.

## Where things go

| To add | Start in | What stops you from forgetting the rest |
| --- | --- | --- |
| An MCP tool | `packages/core/src/mcp/tools` | Types for its input and output; tests that go over every tool |
| A permission for agents | `SCOPES` in `contracts.ts` | Agent Access asks people to allow it by that name |
| A kind of activity | `ActivityDetails` in `contracts.ts` | It does not compile without a sentence on the site page |
| An error code | `STATUS` in `errors.ts` | The type of `SiteError` |
| A button in the console | the page in `console/pages`, with its `case` | A test that presses every button |
| A field of `site.json` | `packages/format/src/index.ts`, with a default | Its default, for every version stored before it existed |
| A table or column | A new step at the end of its list in `db/schema.ts` | Hashes of the shipped steps; a test that a purge leaves nothing |
| A cloud or a database | A folder in `targets` that supplies `ports.ts` | `packages/core/test/conformance.ts`, which every target runs |

## Pull requests

- One change each, with a test that fails without it.
- Commit messages: `type(scope): subject`, for example `fix(sources): stop following a fourth redirect`.
- If an agent wrote it, you are still the author: read it, run it, and be ready to explain it.

## Sign-off

We use the [Developer Certificate of Origin](https://developercertificate.org/) instead of a
contributor agreement. By signing off you state that you may contribute the code under the
[Apache-2.0 licence](LICENSE). Add the line with `git commit --signoff`:

```
Signed-off-by: Your Name <you@example.com>
```

Report security problems privately, as [SECURITY.md](SECURITY.md) describes.
