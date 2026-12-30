# v0.5.0 · What agents did is on record

- What agents did in Sites is listed in Agent Access: the tool, how it ended and the ID of the site, and no text.
  An import with the command-line tool is listed as `import_site`.
- The preview in a chat works under any name that Agent Kit gives to Sites.
- A chat from last month can still open its preview. After an update of the server it said "Resource not found".
- Publishing a site in the moment in which somebody else puts it in the trash changes nothing. It could set the live version.
- The server says its real version to agents. It said 0.3.1.
- The server finishes its reports to Agent Access when it is told to stop.
- The command-line tool is attached to the release: `npm install --global agent-sites-cli-0.5.0.tgz`. It needs Node 22.13.
- The server needs Node 26. The licence is Apache-2.0.

Names, inputs and results of all tools are the same, and so are the databases, the format of a site and its exports.
To upgrade, back up, then start the new version. Going back to v0.4.0 needs no change to the database.
