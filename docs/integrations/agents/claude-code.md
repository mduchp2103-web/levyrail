# Connect Claude Code to Levyrail

Claude Code connects to Levyrail's remote MCP server over HTTP. Nothing to install.

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. The install prompt on your dashboard's
  **Install** page shows the exact address; use that one if it differs.

## Add the server (remote, recommended)

Run these lines in a terminal on macOS or Linux (bash or zsh). Windows is not covered yet: use WSL.

1. Read the key into this terminal without showing it or saving it in your shell history. Paste the
   key and press Enter; nothing appears on screen:

   ```bash
   read -rs LEVYRAIL_API_KEY
   ```

2. Add the server for your user, so it works in every project and stays out of project files:

   ```bash
   claude mcp add --transport http --scope user levyrail https://mcp.levyrail.com/mcp \
     --header "Authorization: Bearer $LEVYRAIL_API_KEY"
   ```

3. Clear the key from the terminal:

   ```bash
   unset LEVYRAIL_API_KEY
   ```

4. Check the connection with `claude mcp list` in the terminal, or `/mcp` inside Claude Code.
   `levyrail` should show as connected.

While the command in step 2 runs, other users of the same computer can see the key in the process
list. Do not run it on a shared computer. We have not found a documented way to add the header that
avoids this.

`--scope user` stores the server, key included, in plain text in your user file `~/.claude.json`. Do
not use `--scope project`: it writes `.mcp.json` in the project, which is often committed to git.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. For `LEVYRAIL_API_URL`, use the API address shown
in the code examples on your dashboard's **Get started** page (for example `https://api.levyrail.com`
once live).

```bash
read -rs LEVYRAIL_API_KEY
claude mcp add --env LEVYRAIL_API_URL=https://api.levyrail.com \
  --env LEVYRAIL_API_KEY="$LEVYRAIL_API_KEY" \
  --transport stdio --scope user levyrail -- npx -y @levyrail/mcp-server
unset LEVYRAIL_API_KEY
```

Keep an option such as `--transport stdio` between the last `--env` and the server name; Claude
Code's docs say a name placed right after `--env` is rejected. As above, the key is visible in the
process list while the command runs: do not run it on a shared computer.

## Keep the key safe

- Keep the key only in Claude Code's user configuration (`--scope user`).
- Never put it in a project file that may be committed to git (`.mcp.json`, `.env`), never in a
  shell profile, and never paste it into the chat.
- Do not open `~/.claude.json` in the agent's own chat or attach it to a chat.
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

1. Ask Claude Code: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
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

1. Ask Claude Code: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Claude Code to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

## Sources

- Claude Code docs, "Connect Claude Code to tools via MCP":
  https://code.claude.com/docs/en/mcp (checked 2026-12-13). Confirms `--transport http`,
  `--header`, `--scope user`, the scopes and their files, `--env` and the `--` separator,
  `claude mcp list` and `/mcp`.
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server. Run the steps once before publishing this page.

<!-- /INTERNAL -->
