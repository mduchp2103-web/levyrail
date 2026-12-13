# Connect your AI agent to Levyrail

Each page tells you how to connect one agent to Levyrail's MCP server. There are two ways in:

- **Remote (recommended):** the agent talks to `https://mcp.levyrail.com/mcp` over HTTP and sends your
  agent key in the header `Authorization: Bearer lr_…`. Nothing to install. Your dashboard shows the
  exact address.
- **stdio (fallback):** the agent runs `npx -y @levyrail/mcp-server` on your computer. Needs Node.js
  22 or later. Available once the package is published; it is not published yet.

The key never goes in a link, a URL, a project file, a shell profile or the chat. Revoke it on the
**Keys** page when you are done trying.

| Agent                                             | Way in                                   | One-click link       | Status                                                    |
| ------------------------------------------------- | ---------------------------------------- | -------------------- | --------------------------------------------------------- |
| [Claude Code](claude-code.md)                     | Remote, `claude mcp add --scope user`    | No                   | Format checked in official docs; not yet run              |
| [Gemini CLI](gemini-cli.md)                       | Remote, `gemini mcp add --scope user`    | No                   | Format checked in official docs; not yet run              |
| [OpenAI Codex CLI](codex-cli.md)                  | Remote, key from an environment variable | No                   | Checked in official source code; docs page not read       |
| [VS Code (Copilot)](vscode.md)                    | Remote, key from an environment variable | Not offered yet      | Format checked in official docs; key handling not yet run |
| [Cursor](cursor.md)                               | Remote, user file `~/.cursor/mcp.json`   | Yes, without the key | Not confirmed: docs read through search summaries only    |
| [Windsurf](windsurf.md)                           | Remote, user file                        | No                   | Not confirmed: docs read through search summaries only    |
| [Claude Desktop](claude-desktop.md)               | stdio only                               | No                   | Waits for the package to be published                     |
| [claude.ai and ChatGPT](claude-ai-and-chatgpt.md) | Not offered                              | No                   | Needs the sign-in (OAuth) MCP server, not live yet        |

Every page ends with the same check: ask the agent to propose a `custom.hello` action, approve it
yourself in the dashboard, then ask the agent to read the receipt.

**Before publishing:** run each page once against Levyrail's server. A page marked "not confirmed"
must not be published until it has been run.
