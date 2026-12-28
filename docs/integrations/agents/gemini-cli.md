# Connect Gemini CLI to Levyrail

Gemini CLI connects to Levyrail's remote MCP server over HTTP. Nothing to install.

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. The install prompt on your dashboard's
  **Install** page shows the exact address; use that one if it differs.

## Add the server (remote, recommended)

Windows is not covered yet: use WSL, or edit the user file by hand (below).

### Option A: edit your user file (recommended)

Open your user settings file `~/.gemini/settings.json` in a text editor and add this entry. Replace
`lr_live_your_agent_key` with your key. (`httpUrl` is the field for streamable HTTP; `url` is for the
older SSE transport.)

```json
{
  "mcpServers": {
    "levyrail": {
      "httpUrl": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer lr_live_your_agent_key" }
    }
  }
}
```

### Option B: one command (macOS or Linux, bash or zsh)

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

3. Clear the key from the terminal: `unset LEVYRAIL_API_KEY`

While the command in step 2 runs, other users of the same computer can see the key in the process
list. Do not run it on a shared computer; use Option A instead.

### Then

Check the connection with `gemini mcp list`, or `/mcp` inside Gemini CLI. Do not add `--trust` or
`"trust": true`: it skips Gemini CLI's confirmation before each tool call.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. Add this entry to `~/.gemini/settings.json`. For
`LEVYRAIL_API_URL`, use the API address shown in the code examples on your dashboard's **Get
started** page (for example `https://api.levyrail.com` once live).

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

List both variables under `env`: Gemini CLI hides sensitive variables of your environment from the
server unless they are listed there.

## Keep the key safe

- Keep the key only in your user settings, `~/.gemini/settings.json`.
- Never put it in a project file that may be committed to git (`.gemini/settings.json` in a project,
  `.env`), never in a shell profile, and never paste it into the chat.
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

1. Ask Gemini CLI: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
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

1. Ask Gemini CLI: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Gemini CLI to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

## Sources

- Gemini CLI docs, "MCP servers with the Gemini CLI", read from the official repository:
  https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md (checked 2026-12-13;
  the same page is published at https://geminicli.com/docs/tools/mcp-server/, which was not
  reachable from our session). Confirms `gemini mcp add` with `--scope`, `--transport http` and
  `--header`, the default scope "project", `httpUrl`, `headers`, `env`, `trust`, environment
  sanitization, `gemini mcp list` and `/mcp`.
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server. Run the steps once before publishing this page.

<!-- /INTERNAL -->
