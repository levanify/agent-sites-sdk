# v0.7.0 · Written with Effect (1 January 2027)

The tools, the addresses, the format of a site and its exports, the commands, the settings and the database are as they
were in v0.6.0.

**To upgrade:**

1. If people sign in through Agent Access, update its server to
   [v0.5.1](https://github.com/levanify/agent-access-sdk/releases/tag/v0.5.1) first. It repairs a security fault, and its
   notes say whom that concerns. With only an owner key there is nothing to do here.
2. Back up, then start the new version. The database does not change.
3. To go back, start v0.6.0 again. It reads what v0.7.0 wrote.

**What breaks, only if you build on the packages in this repository**, for example with a target of your own:

- `@agent-sites/core` is used with Effect. `createPlatform`, `connectPeople` and `expected` are gone. A target gives its
  ports as layers to `platformLayer`, and runs `handle` for each request and `tick` once a minute. `targets/node` and
  `targets/cloudflare` show it, and [docs/design.md](docs/design.md) explains it.
- `Manifest`, `Access`, `AccessLevel` and `Source` of `@agent-sites/format` are schemas of Effect, no longer of Zod.
- Both need `effect`, exactly 4.2.3. `@agent-sites/client`, for the code of a site, is as before.

**What is different:**

- When Agent Access answers with a code that this version does not know, agents and people are told that it could not
  be reached (`upstream`, 502). They were told that something is not allowed (`forbidden`, 403).
- A wrong `site.json` gets the same words as before, with these exceptions. A rule about several fields, such as the
  key that rows need, is told once those fields are right by themselves. A collection or source with the name
  `__proto__` is refused; it was left out without a word.
- Agents that call a tool that does not exist, or with a list instead of named inputs, read other words for it.
- The packed command-line tool is 267 kB instead of 181 kB. It still needs Node 22.13 and nothing else.

**What is better:**

- Sites has the client 0.5.1 of Agent Access. A session that Agent Access ended because somebody proved that the address
  is theirs ends here at once. Before, it could last up to two minutes more.
- When Agent Access is gone for a moment, Sites asks a second time before it says that it cannot be reached.

**Known limits** are in [docs/status.md](docs/status.md#known-limits), and are the same as before.

# v0.6.0 · Fewer connections to Postgres

- A server opens at most 5 connections to Postgres, no longer 10. Set `DATABASE_POOL` if it needs more.
- The database login needs no special rights: it only has to own its database. A pooler such as PgBouncer in
  transaction mode may stand in between. Both are now tested.

Nothing changes with SQLite or on Cloudflare. The tools, the format of a site and the database are as they were in
v0.5.0. There is nothing to do.

# v0.5.0 · What agents did is on record

- What agents did in Sites is listed in Agent Access: the tool, how it ended and the ID of the site, and no text.
  An import with the command-line tool is listed as `import_site`.
- The preview in a chat works under any name that Agent Kit gives to Sites.
- A chat from last month can still open its preview. After an update of the server it said "Resource not found".
- Publishing a site in the moment in which somebody else puts it in the trash changes nothing. It could set the live version.
- A download or upload link that an agent makes opens only what the agent may open. It carried everything the
  person may do, also what is theirs alone.
- A site in the preview cannot make the chat open an address by itself. A click on a link to another website shows
  the address and asks first, and "Open site" always opens the site.
- "Open" under that question works after a second without clicks, so a double click meant for the site opens nothing.
- `agent-sites push --publish` stops with a conflict, exit code 3, if somebody saved a newer version. From a folder
  without changes, it put the old version live.
- Publish and "Make live" in the console answer with a conflict if somebody saved or published since the page was
  opened.
- Filters on `createdAt` and `updatedAt` compare moments: `2027-01-15T08:00:00Z` and `2027-01-15T16:00:00+08:00` find
  the same. What is not a moment, such as `yesterday` or a number, is refused.
- A new name for a site no longer undoes a new address that is saved at the same time.
- Files of saves and imports that failed are deleted together with their site.
- `read_files` lists a binary file once, and a file with an ending such as `.constructor` is a plain download.
- The server says its real version to agents. It said 0.3.1.
- The server finishes its reports to Agent Access when it is told to stop. A request of which only half arrived holds
  it up for three seconds, and no longer for ever.
- The command-line tool is attached to the release: `npm install --global agent-sites-cli-0.5.0.tgz`. It needs Node 22.13.
- The server needs Node 26. The licence is Apache-2.0.

Names, inputs and results of all tools are the same, and so are the format of a site and its exports. The database
gets one new table when the server starts. To upgrade, back up, then start the new version. Links that agents made in
the last 15 minutes before that have to be made again. v0.4.0 does not use the new table, so going back to it needs no
change to the database.
