# Claude with Levyrail remote MCP

## Run it in 5 minutes

Export your Levyrail agent key as `LEVYRAIL_API_KEY` in the environment that launches the client. The remote Streamable HTTP endpoint is `https://mcp.levyrail.com/mcp` and the header is `Authorization: Bearer <agent key>`.

**Claude Code.** Put this entry in a local MCP configuration. Claude Code expands the environment variable when it starts the server connection.

```json
{
  "mcpServers": {
    "levyrail": {
      "type": "http",
      "url": "https://mcp.levyrail.com/mcp",
      "headers": { "Authorization": "Bearer ${LEVYRAIL_API_KEY}" }
    }
  }
}
```

**Claude Desktop.** In clients that take a stdio configuration, bridge the same remote server through `mcp-remote`. Launch Claude Desktop from an environment where the key is present, and restart Desktop after saving the configuration. The environment value is expanded by the bridge.

```json
{
  "mcpServers": {
    "levyrail": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://mcp.levyrail.com/mcp",
        "--header",
        "Authorization: Bearer ${LEVYRAIL_API_KEY}"
      ]
    }
  }
}
```

Ask Claude to call `check_budget`, then `propose_action` for a demo no-op. If policy requires approval, open the dashboard and approve the snapshot yourself. The agent can check `get_receipt`, run its local no-op after authorization, call `report_result` once and read the final receipt. Those are the four tools this demo uses; the server offers three more: `get_action`, `list_actions` and `undo_action`. Approval remains in the dashboard. See the [MCP guide](../../docs/integrations/mcp-server.md).

[MIT](../LICENSE)
