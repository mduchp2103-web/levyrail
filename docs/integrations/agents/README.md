<!-- INTERNAL (not for the public site): note for the writer (C6) -->

**Writer (C6):** copy everything on these pages except INTERNAL blocks. Each starts with an HTML
comment line beginning `INTERNAL (not for the public site)` and ends with the matching `/INTERNAL`
comment. They hold sources, statuses and unconfirmed material and never go on the site.

<!-- /INTERNAL -->

# Connect your AI agent to Levyrail

Each page tells you how to connect one agent to Levyrail's MCP server. There are two ways in:

- **Remote (recommended):** the agent talks to `https://mcp.levyrail.com/mcp` over HTTP and sends your
  agent key in the header `Authorization: Bearer lr_…`. Nothing to install. The install prompt on
  your dashboard's **Install** page shows the exact address.
- **stdio (fallback):** the agent runs `npx -y @levyrail/mcp-server` on your computer. Needs Node.js
  20 or later. Available once the package is published; it is not published yet.

The key never goes in a link, a URL, a project file, a shell profile or the chat. Revoke it on the
**API keys** page when you are done trying.

Windows is not covered yet: use WSL, or edit the agent's user file by hand.

| Agent                                             | Way in                                   |
| ------------------------------------------------- | ---------------------------------------- |
| [Claude Code](claude-code.md)                     | Remote                                   |
| [Gemini CLI](gemini-cli.md)                       | Remote                                   |
| [OpenAI Codex CLI](codex-cli.md)                  | Remote, key from an environment variable |
| [VS Code (Copilot)](vscode.md)                    | Remote, key from an environment variable |
| [Cursor](cursor.md)                               | Remote                                   |
| [Windsurf](windsurf.md)                           | Remote                                   |
| [Claude Desktop](claude-desktop.md)               | stdio, once the package is published     |
| [claude.ai and ChatGPT](claude-ai-and-chatgpt.md) | Not offered yet                          |

Every page for an agent that is offered ends with the same first check: with Notion connected, ask the agent to make a page and
then to verify it with Levyrail. The answer is `VERIFIED` only when Levyrail found the page at the
source. It needs no policy and no approval.

With nothing connected, ask the agent to propose a `custom.hello` action and note the action ID it
gives you; approve it yourself on the dashboard's **Approvals** page; then ask the agent
to read the receipt, which shows the action approved and, until the agent reports a result, not yet
executed.

<!-- INTERNAL (not for the public site): status and one-click links -->

| Agent                 | One-click link                                  | Status                                                                                        |
| --------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Claude Code           | No                                              | Format checked in official docs; not yet run                                                  |
| Gemini CLI            | No                                              | Format checked in official docs; not yet run                                                  |
| OpenAI Codex CLI      | No                                              | Partly confirmed: flags from source, config keys from a search summary; run before publishing |
| VS Code (Copilot)     | Exists, not offered (destination not confirmed) | Format checked in official docs; key handling not yet run                                     |
| Cursor                | Candidate without the key, not confirmed        | Not confirmed: docs read through search summaries only                                        |
| Windsurf              | No (none found)                                 | Not confirmed: docs read through search summaries only                                        |
| Claude Desktop        | No                                              | Waits for the package to be published                                                         |
| claude.ai and ChatGPT | No                                              | Needs the sign-in (OAuth) MCP server of ADR-011a, not live yet                                |

**Before publishing:** run each page once against Levyrail's server. A page marked "not confirmed"
must not be published until it has been run. `api.levyrail.com` in the stdio blocks is not
confirmed as the live API address.

<!-- /INTERNAL -->
