# What has been tested

Written on 24 December 2026, for version 0.1. "Not tested" means nobody has seen it work.

## Agents

| Agent | What was done |
| --- | --- |
| Claude Code 2.1.356 | Built and published a trip site from one sentence, with an API key |
| Antigravity CLI | Added a packing list to that site and published it. Another agent changed the site while it worked; it built on the change and lost nothing |
| Codex 0.179.0 | Its own MCP client signed in through the browser (OAuth), saw all 13 tools it had then, read and edited the site, and had an edit from an old version refused. **Its model has not driven the tools yet** |
| Claude on the web, ChatGPT, Manus, VS Code, Grok Build | Not tested. The cloud ones need a server on the internet |

The plugins pass Claude's and Antigravity's validators and install into empty Claude and Codex homes.
Nobody has used the skills in real work.

## Servers

The same conformance suite runs on each.

| | Tested on | Not tested |
| --- | --- | --- |
| Node with SQLite and disk | This is what most of the work ran on | Windows |
| Node with Postgres 17 | A real Postgres, including its restart under load | RDS, Azure Database |
| S3 | A local S3-compatible server | AWS S3 itself, the ECS task role |
| Azure Blob Storage | Azurite, Microsoft's emulator | Azure itself, managed identity |
| Cloudflare | Cloudflare's own runtime on one machine, with D1, Durable Objects and R2 | A deployment. Local runs do not enforce the 128 MB memory limit, so try a large import first |
| Docker image | Built and run, with SQLite and with Postgres | |
| AWS and Azure modules | Validated, and planned against mocks | Applied to an account |

A site made by two agents was moved from Node with SQLite to the Cloudflare runtime. Its files and all
its data matched by checksum, and it ran there.

## Sign-in

Owner key, one-use links, invites, API keys and the OAuth server are tested, the last with Codex's real
client and Chrome. OpenID Connect was tested with a stand-in provider, not with Entra ID, Okta or
Google.

With Agent Access: signing in, an agent connecting over OAuth, and sharing with a person, an organization,
everyone and somebody invited by email were tested in Chrome against a real Agent Access server on the same
machine, with Agent Sites on Node with Postgres and on Cloudflare's runtime. Groups, the rules of an
organization and removal are tested with a stand-in. Agent Access itself is version 0.1.

## Newer features

| | Seen working | Not tested |
| --- | --- | --- |
| Live updates | In Chrome on Node and on Cloudflare's runtime, and between two servers on one Postgres | Many watchers at once |
| Preview in the chat | In Chrome, in a stand-in for a chat app with VS Code's strict page policy | Claude, ChatGPT or VS Code themselves |
| Webhooks | Against a stand-in receiver, with failures, retries and giving up | A real outside service |
| Domains for single sites | With made-up DNS answers, sign-in included. The real DNS lookup runs on Node and on Cloudflare's runtime | A domain somebody owns, and its certificate |
| Daily copies | Brought back in the console with Chrome. On Cloudflare's runtime, with all Durable Objects deleted, a site got its 100 documents back | A real Cloudflare account |

## Security

Everything under "Newer features" and the connection to Agent Access are newer than the reviews below, and
nobody has attacked them yet.

Two AI reviewers that had not written the code attacked it, and then attacked the fixes. What they
found is fixed, except the limits listed below. The last round of fixes is tested but was not attacked
again. No person outside the project has reviewed it.

## Known limits

- **Whoever imports an archive trusts it**, its files and its data alike.
- **The limit on reading is per network and per server process.** Strangers from one network get 20 seconds
  of database time a minute from a site. Many networks together can still keep a server busy, so put a CDN
  or proxy limit in front of a busy one.
- **Sorting a large collection on Postgres** takes about a tenth of a second for 20,000 documents, and up to
  half a second right after a large import, until Postgres has looked at the new rows.
- **A site with more than 250 MB of data**, or whose archive is over 60 MB, can always be exported, but not
  imported in one piece.
- **The reply to an import that takes more than four minutes is lost on AWS and Azure**, whose load
  balancers hang up after that. The import may still finish, so look at your sites before you try again.
- **An export is not a snapshot.** Documents written while it runs may or may not be in it.
- **Outsiders with a public site's address** can tell when its data changes, even data they cannot read.
- **On Cloudflare a backup has documents up to a day old.** See [Backups](self-hosting.md#backups).
- **One site can lock a visitor out of its sibling sites** with large cookies, unless the sites domain is on
  the Public Suffix List. See [Domains](self-hosting.md#domains).
- **A large job from a member can slow a small server** for up to a few seconds. Budgets keep it there.
- **No malware scanning** of files that agents or people upload.
