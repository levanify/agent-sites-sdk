# Running your own server

One server holds sites for a person, a family or a company. It is the same server everywhere; pick
where it runs.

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

You need Node 22.19 or later and pnpm (`corepack enable` gives you pnpm).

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

### Domains for single sites

The owner of a site can also serve it at a domain of their own, such as `www.china-trip.com`. They add it on
the site's page in the console, which shows two DNS records to create: a `CNAME` that points the domain at
the site's usual address, and a `TXT` record that proves the domain is theirs. The usual address goes on
working, and drafts are only there.

The server cannot make certificates, so the proxy in front of it has to have one for that domain:

- **Caddy** gets them by itself. Let it ask the server first, or anybody could make it request certificates
  for any name. Add to the [`Caddyfile`](#docker):

  ```
  {
  	on_demand_tls {
  		ask http://localhost:8787/_sites/domain-check
  	}
  }

  https:// {
  	tls {
  		on_demand
  	}
  	reverse_proxy localhost:8787
  }
  ```

- **Cloudflare**, for a domain on the same account: add `{ "pattern": "www.china-trip.com", "custom_domain": true }`
  to `routes` and deploy. For domains of other people, use [Cloudflare for
  SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/).
- **AWS**: request a certificate for the domain in Certificate Manager and add it to the load balancer's
  HTTPS listener.
- **Azure**: add the domain to the container app, with a managed certificate.

A visitor is signed in at one address at a time, and what somebody wrote without signing in is theirs only at
the address where they wrote it.

## Settings

Environment variables, the same on every target except where noted. Cloudflare sets data and files
in `wrangler.jsonc`; the AWS and Azure modules set all of these for you.

| Variable | Needed | |
| --- | --- | --- |
| `APP_ORIGIN` | yes | Address of the console: `https://sites.example.com` |
| `SITES_HOST` | yes | Host sites are served under: `example-sites.com` |
| `MASTER_KEY` | yes | `openssl rand -base64 32`. [Keep a copy](#the-two-keys) |
| `OWNER_KEY` | yes, unless you use Agent Access | `openssl rand -hex 24`. Signs you in as the server's owner |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | no | [Company sign-in](#company-sign-in). All three or none |
| `OIDC_LABEL` | no | Name on the sign-in button |
| `OIDC_ALLOWED_DOMAINS` | no | Email domains that may sign in, separated by commas. Empty means any |
| `AGENT_ACCESS_URL`, `AGENT_ACCESS_ID`, `AGENT_ACCESS_SECRET` | no | [Agent Access](#agent-access), instead of the sign-in above. All three or none |

For the container only:

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `8787` | |
| `TRUST_PROXY` | off | `1` behind a load balancer or proxy that sets `X-Forwarded-For` and `X-Forwarded-Proto`. Never otherwise: visitors could then lie about their address |
| `DATA_DIR` | `/data` in the image | Where SQLite and files are kept |
| `DATABASE_URL` | SQLite | `postgres://user:password@host:5432/name?sslmode=verify-full`. The password can be in `PGPASSWORD` instead |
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
OWNER_KEY=$(openssl rand -hex 24)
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
openssl rand -hex 24                              # the owner key
pnpm exec wrangler secret put OWNER_KEY
pnpm run deploy
```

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

## First sign-in

Open `https://sites.example.com/signin` and use the owner key. The first time, it asks for your name and
email: use your work address. You are now the server's owner. Add people on the console's People page, then
connect an agent with the instructions on the Agents page.

## Company sign-in

Without it, the owner makes a one-use sign-in link for each person. With it, people sign in through any
OpenID Connect provider. Register a web application there with this redirect address:

```
https://sites.example.com/callback/oidc
```

The provider must say that the email address is verified; others are refused. **Anyone the provider
lets through becomes a member and can open sites shared with every member**, so limit who that is,
at the provider or with `OIDC_ALLOWED_DOMAINS`.

**Microsoft Entra ID**

```sh
OIDC_ISSUER=https://login.microsoftonline.com/<tenant id>/v2.0
OIDC_CLIENT_ID=<application (client) id>
OIDC_CLIENT_SECRET=<client secret value>
OIDC_LABEL=Microsoft
```

Entra does not send a verified email unless asked. In the app registration, open **Manifest** and make
`optionalClaims.idToken` include both claims:

```json
"idToken": [{ "name": "email" }, { "name": "xms_edov" }]
```

Each person needs an email address in Entra, on a domain your tenant has verified. To choose who can sign
in, turn on **Assignment required** for the enterprise application. Never use the `common` tenant.

**Okta**

```sh
OIDC_ISSUER=https://example.okta.com
OIDC_CLIENT_ID=<client id>
OIDC_CLIENT_SECRET=<client secret>
OIDC_LABEL=Okta
```

Create an *OIDC - Web Application* with the authorization code grant, and assign the people or groups who
may use it. If you use a custom authorization server, the issuer is its own address, such as
`https://example.okta.com/oauth2/default`.

**Google Workspace**

```sh
OIDC_ISSUER=https://accounts.google.com
OIDC_CLIENT_ID=<client id>.apps.googleusercontent.com
OIDC_CLIENT_SECRET=<client secret>
OIDC_LABEL=Google
OIDC_ALLOWED_DOMAINS=example.com
```

Set the consent screen's audience to *Internal*, and set `OIDC_ALLOWED_DOMAINS` as well. Without either,
anyone with a Google account could sign in.

## Agent Access

Agent Access is a separate server that keeps the people, organizations and groups for several products at
once. With it, a site can be shared with one person, a group, an organization, somebody outside by email, or
everyone on the internet, and people are added and removed in one place for every product.

Decide this when you set the server up. Sites made without it belong to no organization and cannot be opened
after you turn it on. To keep them, export them first and import them again.

1. In Agent Access, open *Projects* and connect a project:

   | | |
   | --- | --- |
   | Address | `https://sites.example.com` |
   | Sign-in address | `https://sites.example.com/access/callback` |
   | MCP address | `https://sites.example.com/mcp` |
   | Agents may be allowed to | read, write and publish |

2. Give this server the three values it shows, and remove `OIDC_ISSUER` and the settings that go with it.
   `OWNER_KEY` is no longer used. On Cloudflare, put `AGENT_ACCESS_URL` and `AGENT_ACCESS_ID` under `vars` in
   `wrangler.jsonc`, name `AGENT_ACCESS_SECRET` in place of `OWNER_KEY` under `secrets`, and set it with
   `wrangler secret put AGENT_ACCESS_SECRET`.

What changes:

- **People and Company sign-in** move to Agent Access, and so do API keys and the list of connected agents.
- **Every site belongs to an organization.** Someone in no organization can open what is shared with them and
  make nothing.
- **Admins of an organization** see all its sites under *All sites* and can manage and share them, so none is
  lost when its owner leaves. To open a private one they share it with themselves, which its activity shows.
- **An organization can forbid** public sites or sharing outside it. Public sites then close, within a minute.
- **Someone who is removed** loses access here within a minute. If Agent Access cannot be reached, people who
  were here in the last ten minutes carry on until those are over; nobody else can sign in. Keep it running
  as carefully as this server.

## The two keys

**Master key.** It encrypts the secrets that people enter for data sources and webhooks, and signs sessions. It is in no
backup of the database. Keep a copy in a password manager, apart from the backups.

If you lose it, sites, files, data and people are all still there. The stored source secrets cannot be read
again, by anyone: each has to be entered again in the console, and until then sources and webhooks that use one fail.
Everybody has to sign in to the console again. The same happens if you change it, so change it only if it
has leaked.

**Owner key.** Whoever holds it can sign in as the server's owner. It is needed for the first sign-in and
as a way back in. If you lose it, set a new one and restart; nothing else changes. If it leaked, also look at
the connections and keys in the console and revoke anything you did not make. Whoever used it stays signed in to the
console for up to 30 days unless you change the master key too, which costs what is described above.

## Backups

**Daily copies of each site's data** are made by the server itself and kept for two weeks beside the site's
files. The owner can bring one back in the console, under **Data**. They help after a mistake. They are no
backup of the server: whoever loses the files loses them too.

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

**Cloudflare.** Durable Objects, which hold each site's documents, cannot be copied from outside. The daily
copies in R2 stand in for them, so D1 and R2 together are a whole backup, with documents up to a day old:

```sh
pnpm exec wrangler d1 export agent-sites --remote --output database.sql
```

Then copy the bucket with any tool that speaks S3, such as rclone. D1 can also be
[rolled back](https://developers.cloudflare.com/d1/reference/time-travel/) up to 30 days on the paid plan.

To restore into an empty account, set the same `MASTER_KEY`, copy the files into the new bucket, load the
database before the first deployment and have every site looked at now:

```sh
pnpm exec wrangler d1 execute agent-sites --remote --file database.sql
pnpm exec wrangler d1 execute agent-sites --remote --command "UPDATE sites SET snapshot_at = NULL"
```

A site whose documents are gone gets them from its newest copy. The server does five sites a minute.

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
