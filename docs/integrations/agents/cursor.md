# Connect Cursor to Levyrail

Cursor connects to Levyrail's remote MCP server over HTTP. Nothing to install.

<!-- INTERNAL (not for the public site): unconfirmed -->

> **Not confirmed.** Cursor's documentation site was not reachable when this page was written. The
> formats below come from search summaries of Cursor's official docs, not from the pages themselves.
> Do not publish the JSON blocks until each has been run once in Cursor.

<!-- /INTERNAL -->

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. The install prompt on your dashboard's
  **Install** page shows the exact address; use that one if it differs.

## Add the server (remote, recommended)

Open your global Cursor MCP file, `~/.cursor/mcp.json` (in your home folder, not in a project), in a
text editor and add this entry. Replace `lr_live_your_agent_key` with your key:

```json
{
  "mcpServers": {
    "levyrail": {
      "url": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer lr_live_your_agent_key" }
    }
  }
}
```

Save the file, then check in Cursor's MCP settings that `levyrail` is on and shows its tools.

## One-click link

None yet.

<!-- INTERNAL (not for the public site): unconfirmed install link -->

Candidate link. It adds the server **without the key** (a link must never carry a key: links end up in
browser history and logs); after clicking it, the person adds the `headers` line above to
`~/.cursor/mcp.json`.

```text
cursor://anysphere.cursor-deeplink/mcp/install?name=levyrail&config=eyJ1cmwiOiJodHRwczovL21jcC5sZXZ5cmFpbC5jb20vbWNwIn0%3D
```

How it was built: the server entry `{"url":"https://mcp.levyrail.com/mcp"}`, encoded as base64
(`eyJ1cmwiOiJodHRwczovL21jcC5sZXZ5cmFpbC5jb20vbWNwIn0=`), then URL-encoded (`=` becomes `%3D`). Not
confirmed: the format itself, and whether Cursor writes the link's server to the global file or to the
project file. If it writes `.cursor/mcp.json` in a project, do not offer the link.

<!-- /INTERNAL -->

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. Entry for `~/.cursor/mcp.json`. For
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

## Keep the key safe

- Keep the key only in your global file, `~/.cursor/mcp.json`.
- Never put it in a project file that may be committed to git (`.cursor/mcp.json` in a project,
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

1. Ask Cursor's agent: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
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

1. Ask Cursor's agent: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Cursor's agent to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

## Sources

- Cursor docs, "Model Context Protocol (MCP)": https://cursor.com/docs/context/mcp (checked
  2026-12-13; not reachable from our session, read through search summaries only). Gives
  `~/.cursor/mcp.json` (global) and `.cursor/mcp.json` (project), `url` and `headers` for remote
  servers, and `${env:NAME}` in `headers`. We do not use `${env:NAME}`: it needs the variable in a
  shell profile or the system environment, and a forum report says names ending in `_KEY` are not
  resolved.
- Cursor docs, "MCP Install Links": https://cursor.com/docs/context/mcp/install-links (checked
  2026-12-13; search summary only). Gives
  `cursor://anysphere.cursor-deeplink/mcp/install?name=$NAME&config=$BASE64_ENCODED_CONFIG`.
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server.

<!-- /INTERNAL -->
