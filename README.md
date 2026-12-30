# Agent Sites

Websites that any of your AI agents can build and change, on a server you own.

Ask Claude for a trip planner. Fix it from Codex tomorrow. Let your family tick things off on their
phones. The site, its data and its address stay in one place, and none of it belongs to the agent
that happened to make it.

![A trip planner with an itinerary, weather and tabs for bookings, packing and money](docs/images/china-trip.png)

A site is a folder of static files plus a `site.json`. The server gives it:

- **An address**, private until you share it with a person, a group, your organization or everyone, with
  drafts, versions and one-click rollback.
- **A database.** Collections of JSON documents, with rules for who may read and write each one.
- **Fresh data.** The server fetches weather, prices or your own API on a schedule. API keys stay on
  the server; neither the page nor the agent ever sees them.
- **An MCP server**, so Claude, Codex, Antigravity, VS Code, Manus and others can all work on it. If two
  agents edit at once, the second is told what changed instead of overwriting it.
- **A way out.** Export a site with all its data and import it into any other server.

People decide who can open a site, which outside hosts it may load from, and what its secrets are.
Agents cannot do those things, whatever a prompt tells them.

## Try it

You need Node 26 or later and pnpm (`npm install --global pnpm@10.11.1`).

```sh
pnpm install
pnpm dev
```

Open the address it prints and sign in with the owner key it prints. Then connect an agent. For Claude
Code:

```sh
claude mcp add --transport http agent-sites http://localhost:8787/mcp
```

Start Claude Code, type `/mcp`, choose agent-sites and sign in. For Codex:

```sh
codex mcp add agent-sites --url http://localhost:8787/mcp
```

The console's Agents page has the steps for the others. Then ask for something:

> Use Agent Sites to make a one-page packing list for our trip that my family can tick off on their
> phones. Send me the link to the draft.

There are also [plugins](plugin/README.md) for Claude Code, Codex and Antigravity that add building and
editing skills to the connection.

To look at a finished site first, import the example:

```sh
pnpm build
node packages/cli/dist/cli.js login http://localhost:8787
node packages/cli/dist/cli.js import examples/china-trip
```

`login` asks for a key, which is on the Agents page.

## Set up Agent Access

[Agent Access](https://github.com/levanify/agent-access-sdk) is a small server of its own. It keeps the accounts, groups and
invitations for every Agent Kit product, so people sign in once for all of them. You need it to share sites with particular people. Alone, an owner key is enough.

**1. Start Agent Access**

```sh
git clone https://github.com/levanify/agent-access-sdk.git
cd agent-access-sdk
pnpm install
pnpm dev
```

It prints its address, http://localhost:8788, and an owner key. Sign in with the key, and give your name and
email address. You now run this server.

**2. Connect Agent Sites**

In Agent Access open **Projects**, and fill in **Connect a project**:

| Field | On your own computer | On a server |
| --- | --- | --- |
| Name | Agent Sites | Agent Sites |
| Address | `http://localhost:8787` | `https://sites.example.com` |
| Sign-in address | `http://localhost:8787/access/callback` | `https://sites.example.com/access/callback` |
| MCP address | `http://localhost:8787/mcp` | `https://sites.example.com/mcp` |
| Agents may be allowed to | `read`, `write`, `publish` | the same |

Tick `publish` as well: it is off at first, and without it agents cannot publish a site.

Press **Connect**. It shows three settings, and the secret only this once.

**3. Give Agent Sites the three settings**

In the folder of Agent Sites, with the values you got:

```sh
export AGENT_ACCESS_URL=http://localhost:8788
export AGENT_ACCESS_ID=project_…
export AGENT_ACCESS_SECRET=secret_…
pnpm dev
```

Open http://localhost:8787 and sign in. You go to Agent Access, and come back signed in.

**4. Bring people in**

In Agent Access, make an organization and invite people to it by email address. Then share a site from its page in the console: with a person, a group or everyone in the
organization.

**5. Connect an agent**

Agents sign in by themselves. For Claude Code:

```sh
claude mcp add --transport http agent-sites http://localhost:8787/mcp
```

Start Claude Code, type `/mcp`, choose agent-sites and sign in. A page of Agent Access asks what the agent may do. Under
**Your agents** there, you can take that back, or make a key for a script that cannot open a browser.

**Good to know**

- Set only one of `AGENT_ACCESS_…`, `HOST_APP_…` and `OWNER_KEY`. With two of them the server does not start.
- Decide before you begin to work. With another one of the three, people get other IDs, and cannot open what they
  made before.
- Outside your own computer both servers need an `https://` address. [Running your own server](docs/self-hosting.md) has the settings of this one.
  [Run Agent Access](https://github.com/levanify/agent-access-sdk/blob/main/docs/self-hosting.md) has its settings, with sign-in by Google or a company account.
- With `docker compose`, put the three settings in `.env`. In Docker, `localhost` is the container itself, so give
  Agent Access an address that the container can reach too.
- Whoever is removed in Agent Access loses access here within about a minute.

## Run it for real

The same server runs in Docker, on Cloudflare, on AWS and on Azure. [Running your own
server](docs/self-hosting.md) covers each, and domains, keys, backups and upgrades.

With only an owner key, it is a server for one person. To share sites with others, connect it to
Agent Access, which knows your people, groups and organizations and lets agents in, for this and your
other products. The settings are three variables: see [Set up Agent Access](#set-up-agent-access).

## Status

This is version 0.1 and has not had production use. [What has been tested, and what has
not](docs/status.md) is written down.

Not there yet: custom domains per site, live updates pushed to open pages, and server code inside a site. Sites are static pages with data; anything that
needs its own backend does not fit.

## How it is built

| | |
| --- | --- |
| [`packages/core`](packages/core) | Everything the server does, using web APIs only |
| [`packages/format`](packages/format) | `site.json` and the archive format |
| [`packages/client`](packages/client) | The small library pages use for their data |
| [`packages/cli`](packages/cli) | Import, export, pull, push, and moving between servers |
| [`targets/node`](targets/node) | SQLite or Postgres; disk, S3 or Azure Blob Storage |
| [`targets/cloudflare`](targets/cloudflare) | One Worker, with D1, Durable Objects and R2 |
| [`infra`](infra) | OpenTofu modules for AWS and Azure |
| [`plugin`](plugin) | Skills and connection for agents |

[The design](docs/design.md) explains why. [Contributing](CONTRIBUTING.md) and [security](SECURITY.md)
say how to help and how to report a problem.

Apache-2.0.
