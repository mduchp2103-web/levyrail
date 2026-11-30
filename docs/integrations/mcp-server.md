# Levyrail MCP server (LEV-016)

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets an AI agent ask
Levyrail before it acts. Three tools, one API key, no state of its own. It is a thin layer over the
TypeScript SDK (`@levyrail/sdk`), so the retry rule of `docs/api-spec-v1.md` §1.8 applies to every
call and nothing here is a second implementation of the API.

## Run it

The server speaks MCP over **stdio** and is configured **only** from environment variables:

| Variable            | Required | Meaning                                                                            |
| ------------------- | -------- | ---------------------------------------------------------------------------------- |
| `LEVYRAIL_API_KEY`  | yes      | An agent key (`lr_test_…`, `lr_live_…`). The tenant is whatever it belongs to.     |
| `LEVYRAIL_BASE_URL` | no       | Default `https://api.levyrail.com`; set `http://localhost:8080` for a local stack. |

```json
{
  "mcpServers": {
    "levyrail": {
      "command": "pnpm",
      "args": ["--filter", "@levyrail/mcp-server", "start"],
      "env": { "LEVYRAIL_API_KEY": "lr_test_…" }
    }
  }
}
```

The key is read once at start-up, is never printed, and is never part of an error. A missing or
malformed key stops the process with a message on stderr (stdout carries the protocol). Logs go to
stderr only.

## The tenant comes from the key, and only from the key

No tool takes an organisation, a client, an agent or a user, and every tool input is **strict**: a
call that names one (`org_id`, `client_id`, `agent_id`, `user_id`, …) or any other field the tool
does not have is refused with a validation error the agent can read, never silently dropped
(CLAUDE.md rule 2, `docs/api-spec-v1.md` §1.4). One server process holds one key and so serves one
agent of one organisation; to act for another one starts another process with another key.

## Tools

Every result is one JSON document in a text content block: the API's answer, unchanged.

### `propose_action`

Ask whether an action may run. **Nothing is executed**: the answer is the policy decision and the
action id (`POST /v1/actions`, §4.1). An action whose decision is `REQUIRE_APPROVAL` waits for a
person; there is no tool to approve, to cancel or to decide, so an agent cannot approve itself.

| Input             | Type                          | Notes                                                                                                                           |
| ----------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `type`            | string                        | `<domain>.<verb>`, e.g. `http.request`                                                                                          |
| `payload`         | object                        | exactly what the agent will do; opaque to Levyrail except for the policy checks                                                 |
| `estimate`        | `{ amount_micros, currency }` | what the action may cost, in micro-units as a **string** (`"250000"`), never a number; currency is three capital letters        |
| `expires_at`      | string                        | RFC 3339; the proposal lapses then                                                                                              |
| `idempotency_key` | string, optional              | the same key sends the same proposal once; omitted, the SDK makes one per call; after `outcome_unknown`, the key the error gave |

Result: `{ action_id, type, execution_mode, snapshot_hash, policy: { decision, … }, … }`. The agent
acts **only** when `policy.decision` is `ALLOW`, or after a person has approved a
`REQUIRE_APPROVAL`; on `DENY` it does not act.

### `check_budget`

Read the budget (`GET /v1/budget`, §4.4): limit, spent, held and available, each a string of
micro-units, with `blocked` and `blocked_reason`. Input: `currency` (three capital letters,
optional). A pending amount is never shown as `"0"`.

### `get_receipt`

Read the receipt of one action (`GET /v1/actions/{id}/receipt`, §3.2): policy decision,
authorisation, execution, verification and cost, with the evidence level. Input: `action_id` (UUID).
`verified` is shown only when an independent check passed; a result the agent reported itself is
`self_reported`.

## Errors

A problem of the API becomes a tool result with `isError: true` and one JSON document:
`{ "error": { "code", "status", "retryable", "title", "detail", "remediation", "errors",
"retry_after_seconds" } }` (the members that exist). The agent branches on `code`
(`docs/api-spec-v1.md` §1.7) and, when `retryable` is true, waits `retry_after_seconds` if given.

When no answer arrived (`code: "network_error"`), a call that changes state has an **unknown
outcome**: the server may have done it. `propose_action` is such a call, so after the SDK's retries
(it resends with the same key) the answer is `{ "error": { "code": "network_error",
"outcome_unknown": true, "timed_out", "idempotency_key" } }`. The agent calls `propose_action`
again with **exactly the same arguments and that `idempotency_key`**, never a new one: the server
answers with the action it already made, not a second one. A bare gateway error (a 5xx with no
problem body from the API) is the same, with `outcome_unknown: true` and the key. A read
(`get_receipt`, `check_budget`) has nothing to settle: `outcome_unknown` is `false`. Any other
failure is `{ "error": { "code": "internal_error" } }` with no detail.

## Not in this server

Approving, rejecting, cancelling, executing, reporting a result, policy and kill-switch changes,
keys, usage and the account. Those are for people, the dashboard and the SDK. The three tools are
the whole beta scope of LEV-016 (`docs/BETA_SCOPE.md`).
