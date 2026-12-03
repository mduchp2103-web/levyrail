# MCP server (LEV-016): what it does and what it does not

`packages/mcp-server` lets an MCP client (an agent runtime that speaks the Model Context Protocol)
use Levyrail's public API v1 through three tools. It is a thin layer over the TypeScript SDK
(`packages/sdk-ts`): it adds no rule of its own, so the retry rule of
[`docs/api-spec-v1.md`](../api-spec-v1.md) §1.6–§1.8 and the types of the OpenAPI projection apply
unchanged. The contract is the spec and `apps/api/openapi.json`; where this page differs, they win.

## Scope

- **Transport:** stdio only (the MCP client starts the process). No HTTP listener, no port.
- **Configuration:** environment variables only. `LEVYRAIL_API_URL` (https, or http to localhost,
  checked like the SDK's `baseUrl`) and `LEVYRAIL_API_KEY` (an **agent** key). A missing or invalid
  value stops the process at start with a message that never contains the key.
- **Tenant scope comes from the key and nowhere else.** No tool takes an org, client, agent or key
  as input, and every tool refuses extra input fields.
- **Not here, on purpose:** approving or denying (a person does that), the execution token, the
  result report, the kill switch, policy and usage. An agent that can propose and read must not be
  able to approve itself. They are in the SDK and the API; the MCP server does not claim to cover
  them. Resources, prompts and other MCP features are not offered.

## The three tools

| Tool             | Calls                          | Input                                                                                                                               | Result                                                                   |
| ---------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `propose_action` | `POST /v1/actions` (spec §4.1) | the request body of `proposeAction` (`type`, `execution_mode`, `payload`, `estimate`, `expires_at`) plus optional `idempotency_key` | the API's reply as JSON: `action_id`, `snapshot_hash`, `policy.decision` |
| `check_budget`   | `GET /v1/budget`               | optional `currency` (`^[A-Z]{3}$`)                                                                                                  | the API's `BudgetStatus` as JSON, untouched                              |
| `get_receipt`    | `GET /v1/actions/{id}/receipt` | `action_id` (a UUID)                                                                                                                | the API's `ActionReceiptV1` as JSON, untouched                           |

Rules for the results:

1. **Values come from the API, not from the server.** Amounts stay decimal strings of micro-units
   (spec §0); the server does no arithmetic, no rounding and no defaulting. Pending or unknown
   figures are passed through as the API states them, never turned into `0`.
2. **A proposal is not permission.** The `propose_action` text says so next to the decision:
   `ALLOW` means policy allows it, `REQUIRE_APPROVAL` means a person must still decide, `DENY`
   means do not do it. The tool never executes anything.
3. **API text is data.** Receipt and payload fields are returned as JSON text inside the tool
   result; the server adds no instruction derived from them.
4. **Size:** a result is the API reply, which the SDK already refuses above 1 MiB.

## Errors and the unknown outcome

A failed call is a tool result with `isError: true` whose text is JSON with `code`, `status`
(`null` for a network failure), `retryable`, `outcome_unknown`, `attempts`, `idempotency_key`
and, when the API sent one, `retry_after_seconds` and the field `errors`. It never contains the
key, the request body or the URL's credentials.

- The server makes one `Idempotency-Key` per `propose_action` call (or uses `idempotency_key`
  if given) and the SDK resends with that same key and body (spec §1.8).
- If the outcome of `propose_action` is unknown (`outcome_unknown: true`), the text tells the
  agent to repeat **the same call with the same `idempotency_key`**, which is safe, and not to
  make a new proposal with a new key. There is no other way to learn the outcome, because the
  `action_id` is not known.
- A read (`check_budget`, `get_receipt`) is always safe to repeat.

## Tests that define "done"

Run in process with the SDK's mock API (`tests/contract/mock`), through a real MCP client over the
SDK's in-memory transport, plus one run of the real stdio process:

1. `tools/list` returns exactly the three tools, each with an input schema that refuses extra
   fields; none has a field named like a tenant or a key.
2. `propose_action`: an ALLOW and a REQUIRE_APPROVAL reply come back as the mock gave them; a
   second call with the same `idempotency_key` and body returns the same `action_id`, with
   another body it is a conflict error.
3. `check_budget` and `get_receipt`: the reply equals the API's reply byte for byte in JSON
   terms; an unknown id and a wrong tenant's id give an `isError` result with the API's code.
4. Unknown outcome (mock `drop_after`): `isError`, `outcome_unknown: true`, `idempotency_key`
   present; repeating with that key gets the stored action, and the mock saw one action.
5. The API key appears in no result, no error and no stderr line.
6. Start-up: missing key, key with a space, `http://example.com`, a URL with credentials, each
   exits non-zero with a message and without the key.
7. A mutation test per rule: remove the key from the error text, or let the server default
   `idempotency_key` to a constant, and a test goes red.
