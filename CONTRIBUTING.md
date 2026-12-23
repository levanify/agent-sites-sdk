# Contributing

Fixes and small improvements are welcome as pull requests. For a new feature, or any change to the
site format, open an issue first: the format has to mean the same on every server.

## Set up

Node 22.18 or later and pnpm. Docker is needed only for the tests against Postgres, S3 and Azure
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

Read [`docs/design.md`](docs/design.md) for how it fits together and [`AGENTS.md`](AGENTS.md) for the
rules of the code. They apply to people and agents alike. In short: behaviour goes in
`packages/core`, the same SQL runs on SQLite and Postgres, and tests check what a user can see.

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
