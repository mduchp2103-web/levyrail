# Connect VS Code (GitHub Copilot) to Levyrail

GitHub Copilot in VS Code connects to Levyrail's remote MCP server over HTTP. Nothing to install.

## Before you start

- In the Levyrail dashboard, open the **Keys** page and create an **agent** key. It starts with `lr_`
  and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. Your dashboard shows the exact address; use
  that one if it differs.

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

3. Quit VS Code. Start it again from a terminal (macOS or Linux, bash or zsh) with the key set for
   that start only. Paste the key and press Enter; nothing appears on screen and nothing goes into
   your shell history:

   ```bash
   read -rs LEVYRAIL_API_KEY && export LEVYRAIL_API_KEY
   code
   ```

**Not confirmed:** that a VS Code started this way passes the variable to the Copilot agent's MCP
connection. Run it once before publishing this section.

## One-click link

Not offered yet. VS Code has an install link (`vscode:mcp/install?…`). Its docs do not say that it
writes the Copilot user file above; the command-line way to add a server, `code --add-mcp`, writes the
editor's older profile `mcp.json`, which the docs mark as the deprecated Local format. **Not
confirmed** where the link writes: run it before offering it. The link carries no key. It is:

```text
vscode:mcp/install?%7B%22name%22%3A%22levyrail%22%2C%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fmcp.levyrail.com%2Fmcp%22%7D
```

It is `encodeURIComponent` of `{"name":"levyrail","type":"http","url":"https://mcp.levyrail.com/mcp"}`.
On a web page it goes through `https://vscode.dev/redirect?url=` followed by the link, URL-encoded
once more.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. Entry for `~/.copilot/mcp-config.json`, with the
key set as in step 3:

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

- Keep the key out of every file. Set it only in the terminal you start VS Code from.
- Never put it in a project file that may be committed to git (`.mcp.json`, `.vscode/mcp.json`,
  `.env`), never in a shell profile, and never paste it into the chat.
- When you are done trying, revoke the key on the **Keys** page.

## What the agent can do

Six tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt` and
`report_result`. None of them approves an action. A person approves in the dashboard.

## Check that it works

1. Ask Copilot: "Propose a custom.hello action with Levyrail."
2. Open the Levyrail dashboard and approve the action yourself. Never let the agent click for you.
3. Ask Copilot to read the receipt of that action.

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
- Not yet run against Levyrail's server.
