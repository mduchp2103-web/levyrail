# Connect OpenAI Codex CLI to Levyrail

Codex CLI connects to Levyrail's remote MCP server over HTTP. Nothing to install.

<!-- INTERNAL (not for the public site): status -->

> **Partly confirmed:** flags from Codex's source code, config keys from a search summary of the docs
> and from the source. Run before publishing.

<!-- /INTERNAL -->

## Before you start

- In the Levyrail dashboard, open the **API keys** page and create an **Agent key**. It starts with
  `lr_` and is shown only once.
- The server address is `https://mcp.levyrail.com/mcp`. The install prompt on your dashboard's
  **Install** page shows the exact address; use that one if it differs.

## Add the server (remote, recommended)

Codex can read the key from an environment variable, so the key is never written to a file. The
steps are for macOS or Linux (bash or zsh). Windows is not covered yet: use WSL, or edit the user
file by hand.

1. Add the server once. This writes only the address and the variable's name to your user file
   `~/.codex/config.toml`, not the key:

   ```bash
   codex mcp add levyrail --url https://mcp.levyrail.com/mcp \
     --bearer-token-env-var LEVYRAIL_API_KEY
   ```

   The entry it writes looks like this (you can also add it by hand):

   ```toml
   [mcp_servers.levyrail]
   url = "https://mcp.levyrail.com/mcp"
   bearer_token_env_var = "LEVYRAIL_API_KEY"
   ```

2. Each time, start Codex like this. Paste the key and press Enter; nothing appears on screen, nothing
   goes into your shell history, and the key is gone from the terminal when Codex exits:

   ```bash
   ( read -rs LEVYRAIL_API_KEY && export LEVYRAIL_API_KEY && exec codex )
   ```

3. Check the server with `codex mcp list`.

Do not put the key in your shell profile to save this step.

## Fallback: run the server on your computer (stdio)

Available once the package `@levyrail/mcp-server` is published. It is not published yet; do not use
this block until then. It needs Node.js 20 or later. This form stores the key in your user file
`~/.codex/config.toml`. For `LEVYRAIL_API_URL`, use the API address shown in the code examples on
your dashboard's **Get started** page (for example `https://api.levyrail.com` once live).

Add this entry to `~/.codex/config.toml` by hand and replace `lr_live_your_agent_key` with your key:

```toml
[mcp_servers.levyrail]
command = "npx"
args = ["-y", "@levyrail/mcp-server"]
env = { LEVYRAIL_API_URL = "https://api.levyrail.com", LEVYRAIL_API_KEY = "lr_live_your_agent_key" }
```

Or use one command. While it runs, other users of the same computer can see the key in the process
list; do not run it on a shared computer, and edit the file by hand instead.

```bash
read -rs LEVYRAIL_API_KEY
codex mcp add levyrail --env LEVYRAIL_API_URL=https://api.levyrail.com \
  --env LEVYRAIL_API_KEY="$LEVYRAIL_API_KEY" -- npx -y @levyrail/mcp-server
unset LEVYRAIL_API_KEY
```

## Keep the key safe

- Keep the key in an environment variable set only for Codex (step 2), or in your user file
  `~/.codex/config.toml`.
- Never put it in a project file that may be committed to git (a project's `.codex/config.toml`,
  `.env`), never in a shell profile, and never paste it into the chat.
- Do not open `~/.codex/config.toml` in the agent's own chat or attach it to a chat.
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

1. Ask Codex: "Make a page titled Levyrail test under my Notion page, then verify it with Levyrail." Say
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

1. Ask Codex: "Propose a custom.hello action with Levyrail." It should tell you that the action needs
   approval and give you the action's ID.
2. Open the **Approvals** page of your dashboard and approve that action yourself. Never let the agent
   click for you.
3. Ask Codex to read the receipt of that action. It should show the action as approved and, until the
   agent reports a result, not yet executed.

<!-- INTERNAL (not for the public site): sources -->

## Sources

- OpenAI Codex docs, "Model Context Protocol": https://developers.openai.com/codex/mcp (checked
  2026-12-13). The page was not reachable from our session; we read only its search summary, which
  gives `~/.codex/config.toml`, project `.codex/config.toml` for trusted projects, `url`,
  `bearer_token_env_var` and `http_headers`.
- Codex CLI source, the `codex mcp` command:
  https://github.com/openai/codex/blob/main/codex-rs/cli/src/mcp_cmd.rs (checked 2026-12-13).
  Confirms `codex mcp add [OPTIONS] <NAME> (--url <URL> | -- <COMMAND>...)`, `--bearer-token-env-var`
  (HTTP only), `--env KEY=VALUE` (stdio only), `codex mcp list`, and that `add` writes to
  `~/.codex/config.toml`.
- Codex config types: https://github.com/openai/codex/blob/main/codex-rs/config/src/mcp_types.rs
  (checked 2026-12-13). Confirms the field names `command`, `args`, `env`, `url`,
  `bearer_token_env_var`, `http_headers`.
- `api.levyrail.com` is not confirmed as the live API address.
- Not yet run against Levyrail's server.

<!-- /INTERNAL -->
