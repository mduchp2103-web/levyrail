# Connect VS Code (GitHub Copilot) to Levyrail

GitHub Copilot in VS Code connects to Levyrail's remote MCP server over HTTP. Nothing to install.

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. The install prompt on your dashboard's
  **Install** page shows the exact address; use that one if it differs.

## Add the server (remote, recommended)

VS Code's docs say not to write a key into an MCP file, even a personal one. Instead, the file names
an environment variable, and you set that variable only when you start VS Code.

1. In VS Code, select the **Copilot** agent in a chat session, run **Chat: Open Customizations** and
   select **MCP Servers**. Select **Add Server**, enter the address above, and choose **Global** >
   **Copilot Global**. This writes your user file `~/.copilot/mcp-config.json`.
2. In that server's form, add the header `Authorization` with the value
   `Bearer ${LEVYRAIL_API_KEY}`, exactly as written. The finished entry looks like this:

   ```json
   {
     "mcpServers": {
       "levyrail": {
         "type": "http",
         "url": "https://mcp.levyrail.com/mcp",
         "headers": { "Authorization": "Bearer ${LEVYRAIL_API_KEY}" },
         "tools": ["*"]
       }
     }
   }
   ```

3. Quit VS Code. Start it again from a terminal (macOS or Linux, bash or zsh). Paste the key and press
   Enter; nothing appears on screen, nothing goes into your shell history, and nothing stays in the
   terminal:

   ```bash
   ( read -rs LEVYRAIL_API_KEY && export LEVYRAIL_API_KEY && exec code )
   ```

Windows is not covered yet: use WSL.

The key is then visible to every extension and every integrated terminal of that VS Code. Use it this
way only while trying Levyrail, and revoke the key afterwards.

<!-- INTERNAL (not for the public site): unconfirmed -->

**Not confirmed:** that a VS Code started this way passes the variable to the Copilot agent's MCP
connection. Run it once before publishing this section.

<!-- /INTERNAL -->

## One-click link

None yet.

<!-- INTERNAL (not for the public site): unconfirmed install link -->

VS Code has an install link (`vscode:mcp/install?…`). Its docs do not say that it writes the Copilot
user file above; the command-line way to add a server, `code --add-mcp`, writes the editor's older
profile `mcp.json`, which the docs mark as the deprecated Local format. **Not confirmed** where the
link writes: run it before offering it. The link carries no key. It is:

```text
vscode:mcp/install?%7B%22name%22%3A%22levyrail%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.levyrail.com%2Fmcp%22%7D
```

It is `encodeURIComponent` of `{"name":"levyrail","type":"http","url":"https://mcp.levyrail.com/mcp"}`.
On a web page it goes through `https://vscode.dev/redirect?url=` followed by the link, URL-encoded
once more.

<!-- /INTERNAL -->

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. Entry for `~/.copilot/mcp-config.json`, with the
key set as in step 3. For `LEVYRAIL_API_URL`, use the API address shown in the code examples on your
dashboard's **Get started** page (for example `https://api.levyrail.com` once live).

```json
{
  "mcpServers": {
    "levyrail": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@levyrail/mcp-server"],
      "env": {
        "LEVYRAIL_API_URL": "https://api.levyrail.com",
        "LEVYRAIL_API_KEY": "${LEVYRAIL_API_KEY}"
      },
      "tools": ["*"]
    }
  }
}
```

## Keep the key safe

- Keep the key out of every file. Set it only when you start VS Code, as in step 3.
- Never put it in a project file that may be committed to git (`.mcp.json`, `.vscode/mcp.json`,
  `.env`), never in a shell profile, and never paste it into the chat.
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

1. Ask Copilot: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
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

1. Ask Copilot: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Copilot to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

## Sources

All read from the official VS Code docs repository on 2026-12-13 (pages dated 12/9/2026):

- MCP configuration reference:
  https://github.com/microsoft/vscode-docs/blob/main/docs/agents/reference/mcp-configuration.md,
  published at https://code.visualstudio.com/docs/agents/reference/mcp-configuration. Confirms
  `~/.copilot/mcp-config.json`, `mcpServers`, `type`, `url`, `headers`, `tools`, `${NAME}` in header
  values, "Global > Copilot Global", and that `.vscode/mcp.json`, profile `mcp.json` and `inputs`
  belong to the deprecated Local harness.
- Migration FAQ ("Can Copilot pass a prompted secret to an HTTP MCP server…"):
  https://github.com/microsoft/vscode-docs/blob/main/docs/agent-customization/migrate-customizations.md
- MCP developer guide, "Create an MCP installation or lookup URL":
  https://github.com/microsoft/vscode-docs/blob/main/api/extension-guides/ai/mcp.md
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server.

<!-- /INTERNAL -->
