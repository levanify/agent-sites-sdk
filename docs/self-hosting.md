# Running your own server

One server holds sites for one person, or for the people of one or many organizations. It is the same
server everywhere; pick where it runs.

| | Good for | Data | Files |
| --- | --- | --- | --- |
| [On your machine](#on-your-machine) | Trying it | SQLite | Disk |
| [Docker](#docker) | One machine you look after | SQLite or Postgres | Disk, S3 or Azure |
| [Cloudflare](#cloudflare) | Little to run, close to free when idle | D1 and Durable Objects | R2 |
| [AWS](#aws) | Inside your own account | RDS for PostgreSQL | S3 |
| [Azure](#azure) | Inside your own subscription | PostgreSQL Flexible Server | Blob Storage |

Agents that run in a vendor's cloud, such as claude.ai, ChatGPT and Manus, must be able to reach the
server over the internet with https. Claude Code, Codex and other agents on your own machine can use
a server only you can reach.

## On your machine

You need Node 26 or later and pnpm (`npm install --global pnpm@10.11.1`).

```sh
pnpm install
pnpm dev
```

It prints an address and an owner key. Open the address and sign in with the key. Everything is kept
in `targets/node/.local`; delete that folder to start again.

`pnpm --filter @agent-sites/cloudflare dev` runs the Cloudflare version on your machine instead. No
Cloudflare account is needed.

## Domains

You need two, and for anything but a trial they must be **separate domains you own**:

- the **app host**, for the console, sign-in and agents: `sites.example.com`
- the **sites host**, where each site gets its own name: `trip.example-sites.com`

Sites are pages written by agents. On a separate domain, such a page cannot act as your console, read
its cookies, or damage the name of your main domain if a site is reported as phishing. The server
refuses to start if the app host is the sites host or lies under it.

In DNS, point the app host and a wildcard at the server:

```
sites.example.com      CNAME  <your server>
*.example-sites.com    CNAME  <your server>
```

The TLS certificate must cover both `sites.example.com` and `*.example-sites.com`. A wildcard
covers one level only, which is all that is needed.

**If strangers may make sites on your server**, also ask for your sites domain to be added to the
[Public Suffix List](https://publicsuffix.org/submit/), as `github.io` is. Until browsers know that the
sites under it belong to different people, a hostile site can set a cookie for all of them. It cannot
read another site's cookies or data that way, but enough large cookies lock that visitor out of every
site until they clear them. For a family or a company, where you know who makes sites, it is not needed.

## Settings

Environment variables, the same on every target except where noted. Cloudflare sets data and files
in `wrangler.jsonc`; the AWS and Azure modules set all of these for you.

| Variable | Needed | |
| --- | --- | --- |
| `APP_ORIGIN` | yes | Address of the console: `https://sites.example.com` |
| `SITES_HOST` | yes | Host sites are served under: `example-sites.com` |
| `MASTER_KEY` | yes | `openssl rand -base64 32`. [Keep a copy](#the-two-keys) |
| `AGENT_ACCESS_URL`, `AGENT_ACCESS_ID`, `AGENT_ACCESS_SECRET` | one of the three | For several people: [Agent Access](#people) knows who they are |
| `OWNER_KEY` | | For you alone: `openssl rand -hex 24`. You sign in with it |
| `HOST_APP_URL`, `HOST_APP_SECRET` | | For the people of an app of your own that this server is part of |

Set exactly one of those three. On `localhost` you can set none, and the server makes an owner key.

For the container only:

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `8787` | |
| `TRUST_PROXY` | off | `1` behind a load balancer or proxy that sets `X-Forwarded-For` and `X-Forwarded-Proto`. Never otherwise: visitors could then lie about their address |
| `DATA_DIR` | `/data` in the image | Where SQLite and files are kept |
| `DATABASE_URL` | SQLite | `postgres://user:password@host:5432/name?sslmode=verify-full`. The password can be in `PGPASSWORD` instead |
| `DATABASE_POOL` | `5` | Most connections that one server opens to Postgres |
| `BLOBS` | `files` | `files`, `s3` or `azure` |
| `S3_BUCKET`, `S3_REGION` | | With `BLOBS=s3`. The region falls back to `AWS_REGION` |
| `S3_ENDPOINT` | AWS | For S3-compatible storage that is not AWS |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | the ECS task's role | |
| `AZURE_STORAGE_ACCOUNT_URL` | | With `BLOBS=azure`, signs in with a managed identity |
| `AZURE_STORAGE_CONNECTION_STRING` | | Instead of the account URL |
| `AZURE_STORAGE_CONTAINER` | `agent-sites` | |

`GET /healthz` answers `ok` when the server is up.

More than one container may run at once if they share Postgres and S3 or Azure storage. With SQLite
or `BLOBS=files`, run exactly one.

With Postgres, give the server a login that owns a database of its own. It needs no other rights. A pooler such as
PgBouncer may stand in between, also in transaction mode:

```sql
CREATE ROLE agent_sites LOGIN PASSWORD '...';
CREATE DATABASE agent_sites OWNER agent_sites;
```

## Docker

To try it at <http://localhost:8787>, with data in a volume:

```sh
docker compose up
```

For real use, put a proxy with a certificate in front and write `.env` next to `compose.yaml`:

```sh
cat > .env <<EOF
NODE_ENV=production
APP_ORIGIN=https://sites.example.com
SITES_HOST=example-sites.com
TRUST_PROXY=1
MASTER_KEY=$(openssl rand -base64 32)
OWNER_KEY=$(openssl rand -hex 24)    # or the three AGENT_ACCESS_ settings, see People
EOF
chmod 600 .env
docker compose up --detach
```

The server listens on this machine only, so visitors must come through the proxy. A complete
`Caddyfile`, for a certificate that covers both names:

```
sites.example.com, *.example-sites.com {
	tls /etc/caddy/cert.pem /etc/caddy/key.pem
	reverse_proxy localhost:8787
}
```

To use the Postgres in `compose.yaml` instead of SQLite, add these to `.env` and start with
`docker compose --profile postgres up --detach`. Choose it at the start: nothing copies a SQLite
server into Postgres except [moving its sites](#moving-a-site).

```sh
POSTGRES_PASSWORD=<openssl rand -hex 24>
DATABASE_URL=postgres://postgres:<the same password>@postgres/postgres
```

## Cloudflare

You need both domains on your Cloudflare account and, in practice, the paid Workers plan. Run the
commands from `targets/cloudflare`, after `pnpm install` at the top.

```sh
cd targets/cloudflare
pnpm exec wrangler login
pnpm exec wrangler d1 create agent-sites          # prints a database_id
pnpm exec wrangler r2 bucket create agent-sites
```

In `wrangler.jsonc`, put in the `database_id`, your two hosts under `vars`, and the same hosts under
`routes`. In the DNS of the sites domain, add a proxied record `AAAA` `*` `100::`. Then:

```sh
openssl rand -base64 32                           # save this somewhere safe: the master key
pnpm exec wrangler secret put MASTER_KEY          # paste it
openssl rand -hex 24                              # the owner key, for you alone
pnpm exec wrangler secret put OWNER_KEY
pnpm run deploy
```

For [several people](#people), put `AGENT_ACCESS_URL` and `AGENT_ACCESS_ID` under `vars`, and set the secret
`AGENT_ACCESS_SECRET` instead of `OWNER_KEY`.

Cloudflare's free certificate covers `*.example-sites.com` but not a deeper wildcard such as
`*.sites.example.net`, so use a whole domain for sites.

## AWS

The OpenTofu module in [`infra/aws`](../infra/aws/README.md) runs the container on ECS Fargate with RDS
and S3. Its README has the steps.

## Azure

The OpenTofu module in [`infra/azure`](../infra/azure/README.md) runs the container on Container Apps with
PostgreSQL Flexible Server and Blob Storage. Its README has the steps.

Both modules are validated and planned in tests with made-up cloud answers. Neither has been applied to a
real account yet.

## People

**You alone.** With an owner key, you are the only person. Open the console and sign in with the key. The
Agents page has the key for your agents. You can still open a site to everyone on the internet.

**Several people.** Accounts, groups, organizations and agents are kept by Agent Access, a server of its own
that can serve all your products. [Set up Agent Access](../README.md#set-up-agent-access) has every step.
In short: sign in to it as its operator, open *Projects* and connect this server:

| | |
| --- | --- |
| Address | `https://sites.example.com` |
| Sign-in address | `https://sites.example.com/access/callback` |
| MCP address | `https://sites.example.com/mcp` |

It shows the three `AGENT_ACCESS_` settings once. Put them here in place of `OWNER_KEY` and restart. How
people sign in, who may join and what an organization allows is set there, and so are keys for scripts.

A site belongs to the organization it was made in, and people share it from its page in the console: with a
person, a group, everyone in the organization, somebody outside by email, or everyone on the internet. An
organization can forbid the last two, and then sites that were already public close at once.

**Changing later.** What you made with an owner key belongs to nobody at Agent Access. [Export the
sites](#moving-a-site) before you change, and import them after.

Whoever is removed, or signs out everywhere, is out within a minute, also on sites that are open in their
browser and through their agents.

## The two keys

**Master key.** It encrypts the secrets that people enter for data sources. It is in no backup of the
database. Keep a copy in a password manager, apart from the backups.

If you lose it, sites, files, data and people are all still there. The stored source secrets cannot be read
again, by anyone: each has to be entered again in the console, and until then sources that use one fail.
The same happens if you change it, so change it only if it has leaked.

**Owner key**, if you use one. Whoever holds it is you. If you lose it, set a new one and restart; nothing else
changes. If it leaked, do the same: that ends every session in the console and the key of your agents.
Sites that are open in a browser stay open there for up to 7 days.

## Backups

Back up the **database first and the files second**. Files are named by their content and never
change, so files copied later always include everything the database refers to.

**Docker with SQLite.** Stop it for a moment, so that the copy is whole:

```sh
docker compose stop server
docker compose run --rm -T --no-deps --entrypoint tar server cz -C /data . > backup.tgz
docker compose start server
```

To restore, with the same `MASTER_KEY`:

```sh
docker compose down --volumes      # deletes the data that is there now
docker compose run --rm -T --no-deps --entrypoint tar server xz -C /data < backup.tgz
docker compose up --detach
```

**Docker with Postgres.** The database first, then the files. Nothing has to stop:

```sh
docker compose exec -T postgres pg_dump --username postgres --format custom postgres > database.dump
docker compose run --rm -T --no-deps --entrypoint tar server cz -C /data . > files.tgz
```

To restore, with the same `MASTER_KEY`:

```sh
docker compose stop server
docker compose exec -T postgres pg_restore --username postgres --dbname postgres --clean --if-exists < database.dump
docker compose run --rm -T --no-deps --entrypoint tar server xz -C /data < files.tgz
docker compose start server
```

**AWS and Azure.** The modules turn on point-in-time database backups, for 14 days unless you change it, and
keep deleted files as long. A restore always makes a *new* database server. The safe order is: restore it
beside the old one, stop the containers, copy the data across with `pg_dump` and `pg_restore`, start them
again. Practise this once before you depend on it.

**Cloudflare.** There is no backup of a whole server. D1 (sites, who they are shared with, versions) can be
[rolled back](https://developers.cloudflare.com/d1/reference/time-travel/) up to 30 days on the paid plan.
The documents of each site, in Durable Objects, cannot be rolled back by any command here yet. Export the
sites you cannot lose.

**Any server.** An export has a site's files and all its data, and imports into any other server:

```sh
agent-sites export trip trip.tar.gz
agent-sites import trip.tar.gz
```

It does not include people, secrets, approved hosts or older versions. Until the command-line tool is
published, build it here with `pnpm --filter @agent-sites/cli build` and run `packages/cli/dist/cli.js`
in place of `agent-sites`.

## Moving a site

```sh
agent-sites login https://sites.example.com
agent-sites login https://new.example.org
agent-sites move trip --server https://sites.example.com --to https://new.example.org
```

This copies the site with its data and checks that the copy matches. The old one stays until you trash it.
Enter its secrets, share it and publish it on the new server.

## Upgrades

1. Make a backup.
2. Get the new version and build it: `git pull`, then `docker compose up --build --detach`; or
   `pnpm install` and `pnpm run deploy` for Cloudflare; or push a new image, change `image` and run
   `tofu apply` for AWS and Azure.
3. Open the console and one site.

The server creates any tables it needs when it starts, and several containers may start at once. Going back to
an older version is not tested; restore the backup if you must.

On AWS and Azure, read the plan before you say yes. If it wants to *replace* a database, bucket, storage account
or key vault, stop.
