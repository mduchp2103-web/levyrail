# Connect Gemini CLI to Levyrail

Gemini CLI connects to Levyrail's remote MCP server over HTTP. Nothing to install.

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

2. Add the server to your user settings. `--scope user` matters: without it, Gemini CLI writes to the
   project file `.gemini/settings.json`.

   ```bash
   gemini mcp add --scope user --transport http \
     --header "Authorization: Bearer $LEVYRAIL_API_KEY" \
     levyrail https://mcp.levyrail.com/mcp
   ```

3. Clear the key from the terminal:

   ```bash
   unset LEVYRAIL_API_KEY
   ```

4. Check the connection with `gemini mcp list`, or `/mcp` inside Gemini CLI.

You can also edit your user settings file `~/.gemini/settings.json` by hand. The entry looks like
this (`httpUrl` is the field for streamable HTTP; `url` is for the older SSE transport):

```json
{
  "mcpServers": {
    "levyrail": {
      "httpUrl": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer lr_your_agent_key" }
    }
  }
}
```

Do not add `--trust` or `"trust": true`. It skips Gemini CLI's confirmation before each tool call.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. Add this entry to `~/.gemini/settings.json`:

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

List both variables under `env`: Gemini CLI hides sensitive variables of your environment from the
server unless they are listed there. Gemini CLI shows a stdio server as connected only in a folder
you have trusted.

## Keep the key safe

- Keep the key only in your user settings, `~/.gemini/settings.json`.
- Never put it in a project file that may be committed to git (`.gemini/settings.json` in a project,
  `.env`), never in a shell profile, and never paste it into the chat.
- When you are done trying, revoke the key on the **Keys** page.

## What the agent can do

Six tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt` and
`report_result`. None of them approves an action. A person approves in the dashboard.

## Check that it works

1. Ask Gemini CLI: "Propose a custom.hello action with Levyrail."
2. Open the Levyrail dashboard and approve the action yourself. Never let the agent click for you.
3. Ask Gemini CLI to read the receipt of that action.

## Sources

- Gemini CLI docs, "MCP servers with the Gemini CLI", read from the official repository:
  https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md (checked 2026-12-13;
  the same page is published at https://geminicli.com/docs/tools/mcp-server/, which was not
  reachable from our session). Confirms `gemini mcp add` with `--scope`, `--transport http` and
  `--header`, the default scope "project", `httpUrl`, `headers`, `env`, `trust`, environment
  sanitization, `gemini mcp list` and `/mcp`.
- Not yet run against Levyrail's server. Run the steps once before publishing this page.
