# Connect Claude Code to Levyrail

Claude Code connects to Levyrail's remote MCP server over HTTP. Nothing to install.

## Before you start

- In the Levyrail dashboard, open the **Keys** page and create an **agent** key. It starts with `lr_`
  and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. Your dashboard shows the exact address; use
  that one if it differs.

## Add the server (remote, recommended)

Run these lines in a terminal on macOS or Linux (bash or zsh).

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

`--scope user` stores the server in `~/.claude.json`, which is yours alone. Do not use
`--scope project`: it writes `.mcp.json` in the project, which is often committed to git.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later.

```bash
read -rs LEVYRAIL_API_KEY
claude mcp add --env LEVYRAIL_API_URL=https://api.levyrail.com \
  --env LEVYRAIL_API_KEY="$LEVYRAIL_API_KEY" \
  --transport stdio --scope user levyrail -- npx -y @levyrail/mcp-server
unset LEVYRAIL_API_KEY
```

Keep an option such as `--transport stdio` between the last `--env` and the server name; Claude
Code's docs say a name placed right after `--env` is rejected.

## Keep the key safe

- Keep the key only in Claude Code's user configuration (`--scope user`).
- Never put it in a project file that may be committed to git (`.mcp.json`, `.env`), never in a
  shell profile, and never paste it into the chat.
- When you are done trying, revoke the key on the **Keys** page.

## What the agent can do

Six tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt` and
`report_result`. None of them approves an action. A person approves in the dashboard.

## Check that it works

1. Ask Claude Code: "Propose a custom.hello action with Levyrail."
2. Open the Levyrail dashboard and approve the action yourself. Never let the agent click for you.
3. Ask Claude Code to read the receipt of that action.

## Sources

- Claude Code docs, "Connect Claude Code to tools via MCP":
  https://code.claude.com/docs/en/mcp (checked 2026-12-13). Confirms `--transport http`,
  `--header`, `--scope user`, the scopes and their files, `--env` and the `--` separator,
  `claude mcp list` and `/mcp`.
- Not yet run against Levyrail's server. Run the steps once before publishing this page.
