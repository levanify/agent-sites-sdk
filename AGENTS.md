# Working in this repository

Read `docs/design.md` first. `packages/core/src/contracts.ts` and `ports.ts` are the source of truth
for types and behaviour; do not fork a type that is defined there.

- Behaviour belongs in `packages/core`. If a fix is only needed on one cloud, the contract is leaking.
- SQL must run unchanged on SQLite and Postgres. Only `?` parameters, at most 100 per statement.
- `packages/core`, `format` and `client` use web APIs only: no `node:` imports, `Buffer` or `process`.
- What servers have stored keeps working. Append a migration step, never edit one. A new field of
  `site.json` or of an archive is optional or has a default.
- Expected failures are `SiteError` with a message that says what to do next.
- Never log or store in activity: document contents, secret values, tokens.
- Who people are is Agent Access's, through `people` in the context. Never store an email address or decide
  by one, and never take a principal apart. What a role on a site allows is decided in `actors.ts` and
  `sites/access.ts`. `sites.unchecked` asks nobody, so use it
  only for a site that the caller has already opened.
- What changes a table and its activity entry (`logged`) go in the same batch.
- Trust internal types. Validate where data enters: HTTP, MCP, archives, database JSON is ours.
- Comments say why, not what. No dead code, no speculative options.
- Tests check behaviour through a service or an HTTP request, not private functions.
- Import files with their `.ts` extension.
- Fix what a type or lint error is about. `as` is for rows our own code wrote, not for silencing one.

[`CONTRIBUTING.md`](CONTRIBUTING.md#where-things-go) says where a new tool, permission, page or cloud goes.

Commands: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm format`, `pnpm dev`. `pnpm check` runs the first three.
