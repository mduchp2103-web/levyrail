# Connect Claude Desktop to Levyrail

Claude Desktop runs Levyrail's MCP server on your computer (stdio). This needs Node.js 20 or later
and the package `@levyrail/mcp-server`, which is **not published yet**. Until it is published, Claude
Desktop cannot connect to Levyrail.

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- Install Node.js 20 or later.
- Find the API address in the code examples on your dashboard's **Get started** page (for example
  `https://api.levyrail.com` once live).

## Add the server (stdio, once the package is published)

1. In Claude Desktop, go to **Settings > Developer** and click **Edit Config**. This shows
   `claude_desktop_config.json`, your user file:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
2. Quit Claude Desktop. If the app is open while you edit, it can overwrite your changes.
3. Open the file in a text editor, add this entry, and replace `lr_live_your_agent_key` with your key and
   the API address with the one from your dashboard:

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

4. Save the file and open Claude Desktop again.

If Claude Desktop reports that `npx` is not found, replace `"npx"` with the full path that
`which npx` prints in a terminal.

## Why there is no remote option here yet

- Claude's docs add remote servers in **Customize > Connectors > Add custom connector**, not in
  `claude_desktop_config.json`.
- That dialog can send a fixed key in a request header. We do not offer it yet: we have not tried it,
  the key is stored by Anthropic and the requests come from Anthropic's servers, and on Team and
  Enterprise plans one key is shared by everyone in the organization.
- A sign-in connector, where you never copy a key, is planned but not live.
- We do not recommend third-party bridges such as `mcp-remote`. It is not made by Levyrail or
  Anthropic, and it also needs Node.js.

## One-click link

None.

## Keep the key safe

- Keep the key only in `claude_desktop_config.json`, your user file.
- Never put it in a project file that may be committed to git (`.mcp.json`, `.env`), never in a
  shell profile, and never paste it into the chat.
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

1. Ask Claude: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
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

1. Ask Claude: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Claude to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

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
- The `which npx` advice is general Node.js practice, not from Claude's docs.
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server (the package is not published).

<!-- /INTERNAL -->
