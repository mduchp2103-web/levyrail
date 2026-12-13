# Connect Windsurf to Levyrail

Windsurf (Cascade) connects to Levyrail's remote MCP server over HTTP. Nothing to install.

> **Not confirmed.** Windsurf's documentation site was not reachable when this page was written. The
> format below comes from search summaries of Windsurf's official docs, which also disagree about
> which file Cascade reads. Do not publish this page until it has been run once in Windsurf.

## Before you start

- In the Levyrail dashboard, open the **Keys** page and create an **agent** key. It starts with `lr_`
  and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. Your dashboard shows the exact address; use
  that one if it differs.

## Add the server (remote, recommended)

Open Windsurf's MCP configuration file from Cascade's MCP settings. For the stable release it is
`~/.codeium/windsurf/mcp_config.json`, in your home folder. Add this entry and replace
`lr_your_agent_key` with your key:

```json
{
  "mcpServers": {
    "levyrail": {
      "serverUrl": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer lr_your_agent_key" }
    }
  }
}
```

Save the file, refresh the MCP servers in Cascade, and check that `levyrail` shows its tools.

## One-click link

None. We found no official install link for Windsurf.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later.

```json
{
  "mcpServers": {
    "levyrail": {
      "command": "npx",
      "args": ["-y", "@levyrail/mcp-server"],
      "env": {
        "LEVYRAIL_API_URL": "https://api.levyrail.com",
        "LEVYRAIL_API_KEY": "lr_your_agent_key"
      }
    }
  }
}
```

## Keep the key safe

- Keep the key only in Windsurf's user file in your home folder.
- Never put it in a project file that may be committed to git (`.env` or any file in a project),
  never in a shell profile, and never paste it into the chat.
- When you are done trying, revoke the key on the **Keys** page.

## What the agent can do

Six tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt` and
`report_result`. None of them approves an action. A person approves in the dashboard.

## Check that it works

1. Ask Cascade: "Propose a custom.hello action with Levyrail."
2. Open the Levyrail dashboard and approve the action yourself. Never let the agent click for you.
3. Ask Cascade to read the receipt of that action.

## Sources

- Windsurf docs, "Model Context Protocol (MCP)": https://docs.windsurf.com/windsurf/cascade/mcp
  (checked 2026-12-13; not reachable from our session, read through search summaries only). Gives
  `~/.codeium/windsurf/mcp_config.json`, `serverUrl` or `url` for remote HTTP servers, `headers`,
  and `${env:NAME}` interpolation.
- Devin docs for Windsurf, "Model Context Protocol (MCP)":
  https://docs.devin.ai/windsurf/plugins/cascade/mcp (checked 2026-12-13; search summary only). Says
  the "Open MCP config file" action may open a different file, `~/.config/devin/mcp_config.json`.
  **Not confirmed which file your build reads.**
- VS Code docs list `~/.codeium/windsurf/mcp_config.json` as Windsurf's file:
  https://github.com/microsoft/vscode-docs/blob/main/docs/agents/reference/mcp-configuration.md
  (checked 2026-12-13).
- Not yet run against Levyrail's server.
