# Levyrail MCP server (`@levyrail/mcp-server`)

A Model Context Protocol server, over stdio or HTTP, that gives an MCP client seven tools of the
public v1 API, through [`@levyrail/sdk`](https://github.com/mduchp2103-web/levyrail/blob/main/packages/sdk-ts/README.md): `propose_action`, `check_budget`,
`get_receipt`, `get_action`, `list_actions`, `report_result` and `undo_action`, plus `verify` and
`get_verification` where the API serves verifications (`LEVYRAIL_MCP_VERIFY` below), and
`get_confirmations` where it serves confirmations (no version of the API does yet). The contract is [`docs/integrations/mcp-server.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/mcp-server.md);
the API's is [`docs/api-spec-v1.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/api-spec-v1.md). Apache License 2.0 (see `LICENSE` and `NOTICE`). The command is `levyrail-mcp`. If npm
does not find the package, its first release is not out yet: [build it from the repository](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/npm-packages.md). Tested with the MCP TypeScript SDK's own client over stdio; other MCP clients are
expected to work through the same protocol, but have not been tested here.

## Configuration

For the stdio entry, environment variables only. Two are required (the HTTP entry reads no key:
it takes the caller's `Authorization: Bearer` key; see the contract above):

- `LEVYRAIL_API_URL`: an https address (or http to `localhost` / `127.0.0.1` / `[::1]`), with no
  user name, query or fragment. `LEVYRAIL_BASE_URL`, the name in the SDKs' examples, is read when
  this one is not set.
- `LEVYRAIL_API_KEY`: an **agent** key, of the documented shape (`lr_test_…` or `lr_live_…`). It
  decides the tenant; no tool takes an org, client, agent or key.
- `LEVYRAIL_MCP_VERIFY` (optional): `auto` (the default) offers `verify` and `get_verification`
  only when the API's usage answer says it serves them; `on` offers them without asking; `off`
  never does. Any other value stops the start. See the contract above.
- `LEVYRAIL_MCP_PUBLIC_CHECK` (optional, planned: ADR-038 §8 A1, proposed): only the exact value
  `on` offers `check_public_page`, which asks the API to read a public page for a text. No version
  of the API serves its route yet. A `VERIFIED` check stays public for 90 days and cannot be
  withdrawn by the asker. Only the stdio entry offers it so far. Each call with `url` and `contains`
  makes a new counted check, even for the same page and text; a check still `reading` after the
  tool's reads is read later by calling it with its `public_id` alone, which asks for no new check.
  When a create's outcome is unknown (no answer, a `5xx`, or an answer of the wrong form), the tool
  says so and never sends it again (hard rule 5): do not ask again at once. The API's own switch
  stays off until F14-1 (the trusted forwarder) is fixed.

One call of the API takes at most 35 s (two attempts of 15 s, one wait of at most 5 s). `report_result`
makes two, and starts the second only within 20 s: 55 s at most. Both are under the 60 s an MCP client
waits by default, so an unknown outcome always reaches the agent with its key. These
limits are fixed. A missing or invalid value stops the process at start with exit code 2 and a message on stderr that
never contains the key.

## Adding it to an MCP client

Most MCP clients read a JSON file like this (the file's name and place depend on the client):

```json
{
  "mcpServers": {
    "levyrail": {
      "command": "npx",
      "args": ["-y", "@levyrail/mcp-server"],
      "env": { "LEVYRAIL_API_URL": "https://api.example.com", "LEVYRAIL_API_KEY": "lr_test_…" }
    }
  }
}
```

Keep that file private: it holds the key. From a clone of the repository, the command is `pnpm` with the
arguments `--dir /path/to/levyrail/packages/mcp-server exec tsx src/main.ts`.

## What the tools give back

The API's reply as JSON text, untouched: amounts stay decimal strings of micro-units, pending
figures stay as the API states them. `propose_action` adds one line saying that a proposal is not
permission (`ALLOW`: policy allows it, nothing has been executed; `REQUIRE_APPROVAL`: a person must
still decide; `DENY`: do not do it). A failure is an `isError` result whose JSON has `code`,
`status`, `retryable`, `outcome_unknown`, `attempts`, `idempotency_key` and, when the API sent them,
`retry_after_seconds`, `detail` when it is a code such as `invalid_title`, `errors`, `scope` (of a `kill_switch_active`), and `limit` and `held` (of a
`wallet_limit_exceeded`; `held` only for `per_day` or `per_month`, a decimal string of atomic
units), and `reason` (of a `not_undoable`). When the outcome of a proposal is unknown, repeat the same call with the reported
`idempotency_key`: the API answers with the stored action.

## What it does not do

No approving or denying (a person does that), no kill switch, no policy and no usage: they are in
the SDK and the API. No resources or prompts. It executes nothing: `report_result` asks the API for the execution token and uses it inside the same call, so the agent never holds one, and only reports
what the agent did with its own tools. The HTTP entry (`src/http-main.ts`) is described in
[`docs/integrations/mcp-server.md`](https://github.com/mduchp2103-web/levyrail/blob/main/docs/integrations/mcp-server.md).

## Try it against the mock

In a clone of the repository:

```sh
pnpm install
pnpm exec tsx tests/contract/mock/cli.ts   # prints the URL and an agent key; it keeps running
# in a second terminal:
LEVYRAIL_API_URL=<url> LEVYRAIL_API_KEY=<agent key> \
  pnpm --dir packages/mcp-server exec tsx src/main.ts
```

The process then speaks MCP on stdin and stdout (try it with an MCP inspector, or see
`test/stdio.test.ts`). The mock is a strict stand-in for the contract, not the API.
