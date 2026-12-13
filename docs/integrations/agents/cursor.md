# Connect Cursor to Levyrail

Cursor connects to Levyrail's remote MCP server over HTTP. Nothing to install.

> **Not confirmed.** Cursor's documentation site was not reachable when this page was written. The
> formats below come from search summaries of Cursor's official docs, not from the pages themselves.
> Do not publish the link or the JSON blocks until each has been run once in Cursor.

## Before you start

- In the Levyrail dashboard, open the **Keys** page and create an **agent** key. It starts with `lr_`
  and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. Your dashboard shows the exact address; use
  that one if it differs.

## Add the server (remote, recommended)

Open your global Cursor MCP file, `~/.cursor/mcp.json` (in your home folder, not in a project), and
add this entry. Replace `lr_your_agent_key` with your key:

```json
{
  "mcpServers": {
    "levyrail": {
      "url": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer lr_your_agent_key" }
    }
  }
}
```

Save the file, then check in Cursor's MCP settings that `levyrail` is on and shows its tools.

## One-click link

The link adds the server **without the key**. A link must never carry a key: links end up in browser
history and logs. After you click it, open `~/.cursor/mcp.json` and add the `headers` line above.

```text
cursor://anysphere.cursor-deeplink/mcp/install?name=levyrail&config=eyJ1cmwiOiJodHRwczovL21jcC5sZXZ5cmFpbC5jb20vbWNwIn0%3D
```

How it was built: the server entry `{"url":"https://mcp.levyrail.com/mcp"}`, encoded as base64
(`eyJ1cmwiOiJodHRwczovL21jcC5sZXZ5cmFpbC5jb20vbWNwIn0=`), then URL-encoded (`=` becomes `%3D`). Not
confirmed: whether Cursor writes the link's server to the global file or to the project file. Check
before publishing; if it writes `.cursor/mcp.json` in a project, do not offer the link.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. Entry for `~/.cursor/mcp.json`:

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

- Keep the key only in your global file, `~/.cursor/mcp.json`.
- Never put it in a project file that may be committed to git (`.cursor/mcp.json` in a project,
  `.env`), never in a shell profile, and never paste it into the chat.
- When you are done trying, revoke the key on the **Keys** page.

## What the agent can do

Six tools: `propose_action`, `check_budget`, `get_action`, `list_actions`, `get_receipt` and
`report_result`. None of them approves an action. A person approves in the dashboard.

## Check that it works

1. Ask Cursor's agent: "Propose a custom.hello action with Levyrail."
2. Open the Levyrail dashboard and approve the action yourself. Never let the agent click for you.
3. Ask the agent to read the receipt of that action.

## Sources

- Cursor docs, "Model Context Protocol (MCP)": https://cursor.com/docs/context/mcp (checked
  2026-12-13; not reachable from our session, read through search summaries only). Gives
  `~/.cursor/mcp.json` (global) and `.cursor/mcp.json` (project), `url` and `headers` for remote
  servers, and `${env:NAME}` in `headers`. We do not use `${env:NAME}` here: it needs the variable in
  a shell profile or the system environment.
- Cursor docs, "MCP Install Links": https://cursor.com/docs/context/mcp/install-links (checked
  2026-12-13; search summary only). Gives
  `cursor://anysphere.cursor-deeplink/mcp/install?name=$NAME&config=$BASE64_ENCODED_CONFIG`.
- Not yet run against Levyrail's server.
