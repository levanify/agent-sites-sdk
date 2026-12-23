# Working in this repository

Read `docs/design.md` first. `packages/core/src/contracts.ts` and `ports.ts` are the source of truth
for types and behaviour; do not fork a type that is defined there.

- Behaviour belongs in `packages/core`. If a fix is only needed on one cloud, the contract is leaking.
- SQL must run unchanged on SQLite and Postgres. Only `?` parameters, at most 100 per statement.
- `packages/core` uses web APIs only: no `node:` imports, no `Buffer`, no `process`.
- Expected failures are `SiteError` with a message that says what to do next.
- Never log or store in activity: document contents, secret values, tokens.
- Trust internal types. Validate where data enters: HTTP, MCP, archives, database JSON is ours.
- Comments say why, not what. No dead code, no speculative options.
- Tests check behaviour through a service or an HTTP request, not private functions.
- Import files with their `.ts` extension.

Commands: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm format`, `pnpm dev`.
