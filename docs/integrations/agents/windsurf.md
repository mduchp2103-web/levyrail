# Connect Windsurf to Levyrail

Windsurf (Cascade) connects to Levyrail's remote MCP server over HTTP. Nothing to install.

<!-- INTERNAL (not for the public site): unconfirmed -->

> **Not confirmed.** Windsurf's documentation site was not reachable when this page was written. The
> format below comes from search summaries of Windsurf's official docs, which also disagree about
> which file Cascade reads. Do not publish this page until it has been run once in Windsurf.

<!-- /INTERNAL -->

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. The install prompt on your dashboard's
  **Install** page shows the exact address; use that one if it differs.

## Add the server (remote, recommended)

Open Windsurf's MCP configuration file from Cascade's MCP settings. For the stable release it is
`~/.codeium/windsurf/mcp_config.json`, in your home folder. Add this entry and replace
`lr_live_your_agent_key` with your key:

```json
{
  "mcpServers": {
    "levyrail": {
      "serverUrl": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer lr_live_your_agent_key" }
    }
  }
}
```

Save the file, refresh the MCP servers in Cascade, and check that `levyrail` shows its tools.

## One-click link

None.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. For `LEVYRAIL_API_URL`, use the API address
shown in the code examples on your dashboard's **Get started** page (for example
`https://api.levyrail.com` once live).

```json
{
  "mcpServers": {
    "levyrail": {
      "command": "npx",
      "args": ["-y", "@levyrail/mcp-server"],
      "env": {
        "LEVYRAIL_API_URL": "https://api.levyrail.com",
        "LEVYRAIL_API_KEY": "lr_live_your_agent_key"
      }
    }
  }
}
```

## Keep the key safe

- Keep the key only in Windsurf's user file in your home folder.
- Never put it in a project file that may be committed to git (`.env` or any file in a project),
  never in a shell profile, and never paste it into the chat.
- Do not open this file in the agent's own chat or attach it to a chat.
- When you are done trying, revoke the key on the **API keys** page.

## What the agent can do

Seven tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt`,
`report_result` and `undo_action` (it proposes the undo of an action; a person approves it). None of
them approves an action. A person approves in the dashboard.

Two more, `verify` and `get_verification`, when the server offers checks: Levyrail reads the source
and says whether what the agent wrote is there. They need no policy and no approval. A sandbox key
cannot verify, and there is a daily limit.

## Check that it works

### First: a check at the source

You need Notion connected on the **Connections** page of your dashboard, and a tool in this agent that
makes Notion pages.

1. Ask Cascade: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
   which page, and pick one that the Notion connection can read: under any other page the verdict is
   `NOT_FOUND`, although the page exists.
2. The answer should start with `VERIFIED` and give a verification ID. Any other verdict means the
   page is not confirmed. Do not ask the agent to make it again before you have looked in Notion.
   "Still reading" means: ask for the verification again later.
3. Open the receipt in your dashboard: its address, then `/v/` and the verification ID. Once there is
   a verdict you can download the evidence pack there. A public link is offered for a `VERIFIED` check
   once its receipt is signed, if your role allows it.

### Or: a proposal that you approve

This needs no connected source.

1. Ask Cascade: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Cascade to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

## Sources

- Windsurf docs, "Model Context Protocol (MCP)": https://docs.windsurf.com/windsurf/cascade/mcp
  (checked 2026-12-13; not reachable from our session, read through search summaries only). Gives
  `~/.codeium/windsurf/mcp_config.json`, `serverUrl` or `url` for remote HTTP servers, `headers`,
  and `${env:NAME}` interpolation. No install link found.
- Devin docs for Windsurf, "Model Context Protocol (MCP)":
  https://docs.devin.ai/windsurf/plugins/cascade/mcp (checked 2026-12-13; search summary only). Says
  the "Open MCP config file" action may open a different file, `~/.config/devin/mcp_config.json`.
  **Not confirmed which file your build reads.**
- VS Code docs list `~/.codeium/windsurf/mcp_config.json` as Windsurf's file:
  https://github.com/microsoft/vscode-docs/blob/main/docs/agents/reference/mcp-configuration.md
  (checked 2026-12-13).
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server.

<!-- /INTERNAL -->
