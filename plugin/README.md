# Agent Sites

Build and edit small websites that keep their data and that any of your AI agents can open and change.

This plugin adds two skills, `build-site` and `edit-site`, and connects to the server at
<http://localhost:8787/mcp>. You sign in to that server when an agent first uses it.

Put this folder and the marketplace files beside it in a git repository, or use them from disk. In
the commands below, `<source>` is that repository (`owner/repo`) or the folder that contains
`plugin/`.

| Agent | Install |
| --- | --- |
| Claude Code | `claude plugin marketplace add <source>`, then `claude plugin install agent-sites@agent-sites` |
| Codex | `codex plugin marketplace add <source>`, then `codex plugin add agent-sites@agent-sites` |
| Antigravity | `agy plugin install <source>/plugin` |
| Anything else that speaks MCP | Add `http://localhost:8787/mcp` as a remote MCP server |

These files are generated. Run `agent-sites plugin <server> <folder>` to make them again for
another server or a newer version.
