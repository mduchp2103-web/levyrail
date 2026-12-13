# Connect Claude Desktop to Levyrail

Claude Desktop runs Levyrail's MCP server on your computer (stdio). This needs Node.js 20 or later
and the package `@levyrail/mcp-server`, which is **not published yet**. This page is ready for the
day it is published; until then, Claude Desktop cannot connect to Levyrail.

## Before you start

- In the Levyrail dashboard, open the **Keys** page and create an **agent** key. It starts with `lr_`
  and is shown only once.
- Install Node.js 20 or later.

## Add the server (stdio, once the package is published)

1. In Claude Desktop, go to **Settings > Developer** and click **Edit Config**. This shows
   `claude_desktop_config.json`, your user file:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
2. Quit Claude Desktop. If the app is open while you edit, it can overwrite your changes.
3. Add this entry and replace `lr_your_agent_key` with your key:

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

4. Save the file and open Claude Desktop again.

## Why there is no remote option here yet

- Claude's docs add remote servers in **Customize > Connectors > Add custom connector**, not in
  `claude_desktop_config.json`.
- That dialog can send a fixed key in a request header. We do not offer it yet: we have not run it,
  the key is stored by Anthropic and the requests come from Anthropic's servers, and on Team and
  Enterprise plans one key is shared by everyone in the organization.
- A sign-in (OAuth) connector, where you never copy a key, is planned but not live.
- We do not recommend third-party bridges such as `mcp-remote`. It is not made by Levyrail or
  Anthropic, and it also needs Node.js.

## One-click link

None.

## Keep the key safe

- Keep the key only in `claude_desktop_config.json`, your user file.
- Never put it in a project file that may be committed to git (`.mcp.json`, `.env`), never in a
  shell profile, and never paste it into the chat.
- When you are done trying, revoke the key on the **Keys** page.

## What the agent can do

Six tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt` and
`report_result`. None of them approves an action. A person approves in the dashboard.

## Check that it works

1. Ask Claude: "Propose a custom.hello action with Levyrail."
2. Open the Levyrail dashboard and approve the action yourself. Never let the agent click for you.
3. Ask Claude to read the receipt of that action.

## Sources

- Claude docs, "Add a connector that isn't in the directory":
  https://claude.com/docs/connectors/custom/add-unlisted (checked 2026-12-13). Confirms custom
  connectors by URL in **Customize > Connectors**, the **API key** and **Request headers** options,
  that Claude connects from Anthropic's infrastructure, and that on Team and Enterprise plans the
  key is shared.
- Claude docs, "Connect an example server" (MCP Apps getting started):
  https://claude.com/docs/connectors/building/mcp-apps/getting-started (checked 2026-12-13).
  Confirms **Settings > Developer > Edit Config**, the `mcpServers` / `command` / `args` format, and
  restarting the app.
- Claude docs, "Set up imported local MCP servers":
  https://claude.com/docs/third-party/claude-desktop/import (checked 2026-12-13). Confirms quitting
  the app before editing the file, and the `env` values.
- File paths: VS Code docs, MCP configuration reference, discovery table:
  https://github.com/microsoft/vscode-docs/blob/main/docs/agents/reference/mcp-configuration.md
  (checked 2026-12-13). **Not confirmed on Claude's own docs**; check before publishing.
- Not yet run against Levyrail's server (the package is not published).
