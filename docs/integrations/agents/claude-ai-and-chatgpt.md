# claude.ai and ChatGPT

Levyrail is not offered for claude.ai or ChatGPT yet.

Both add a remote MCP server inside the web app, and the connection starts from the provider's
servers, not from your computer. The safe way for them is a sign-in: you add Levyrail's address, sign
in to Levyrail, and never copy a key. That sign-in for the MCP server is planned but not live.

- **ChatGPT:** as far as we found, its custom MCP connectors take a sign-in (OAuth) or no sign-in, and
  no fixed key. So it waits for the sign-in.
- **claude.ai:** its custom connectors can also send a fixed key in a request header. We do not offer
  that yet: we have not tried it, the key is stored by Anthropic, and on Team and Enterprise plans one
  key is shared by everyone in the organization.

Until then, use an agent that runs on your computer, such as Claude Code, Cursor or Gemini CLI. See
the list in [README.md](README.md).

<!-- INTERNAL (not for the public site): sources -->

## Sources

- Claude docs, "Add a connector that isn't in the directory":
  https://claude.com/docs/connectors/custom/add-unlisted (checked 2026-12-13). Confirms custom
  connectors by URL, the **API key** and **Request headers** options, connections from Anthropic's
  infrastructure, and the shared key on Team and Enterprise plans.
- OpenAI docs, "Add custom MCP server":
  https://developers.openai.com/api/docs/guides/custom-mcp-server (checked 2026-12-13; not reachable
  from our session, read through a search summary only). Gives the authentication options OAuth, No
  authentication, and OAuth or no authentication. **Not confirmed from the page itself.**
- OpenAI docs, "ChatGPT Developer mode": https://developers.openai.com/api/docs/guides/developer-mode
  (checked 2026-12-13; search summary only).
- Levyrail: `docs/adr/ADR-011a-remote-mcp-oauth.md` (status Proposed).

<!-- /INTERNAL -->
