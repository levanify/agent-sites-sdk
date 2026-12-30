# Contributing

Fixes and small improvements are welcome as pull requests. For a new feature, or any change to the
site format, open an issue first: the format has to mean the same on every server.

## Set up

[`AGENTS.md`](AGENTS.md) has the commands, where things go and the rules of the code, for people and agents alike.
[`docs/design.md`](docs/design.md) says how it fits together. Docker is needed only for the tests against Postgres, S3 and
Azure storage, and for the infrastructure modules.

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
