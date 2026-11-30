# Make, Zapier and any HTTP tool (LEV-017)

Levyrail is an HTTP API, so a scenario in Make, a Zap in Zapier or a flow in any other tool that can
send an HTTP request can ask before it acts. There is no app to install: you use the tool's own
"HTTP / Webhooks" step, five times, in the order of the
[quickstart](quickstart.md). The contract is [`docs/api-spec-v1.md`](../api-spec-v1.md) and
[`apps/api/openapi.json`](../../apps/api/openapi.json); where this page and they differ, they win.

> **Status.** The routes below are `planned` until their tickets ship (spec §2). To try the flow
> today, run the mock API on your own machine (see "Try it without the real API" below).

## What you need

- An **agent key** (`lr_test_…`): store it in the tool's connection or secret storage, never in a
  step's text, a log or a shared template.
- A person with their own key or a session in the dashboard to **approve**. A workflow cannot approve
  its own action, and none of these steps tries to.

Every request sends `Authorization: Bearer <agent key>` and `Content-Type: application/json`, and
every request that **creates** something also sends `Idempotency-Key` (below).

## The five steps

| #   | Step                | Request                                           | Body (JSON)                                                           | Keep for later                                  |
| --- | ------------------- | ------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------- |
| 1   | Propose             | `POST /v1/actions`                                | `type`, `payload`, `estimate {amount_micros, currency}`, `expires_at` | `action_id`, `snapshot_hash`, `policy.decision` |
| 2   | Wait for the answer | `GET /v1/actions/{action_id}`                     | none                                                                  | `status.authorization`                          |
| 3   | Ask to execute      | `POST /v1/actions/{action_id}/execution-token`    | none                                                                  | `execution_token`                               |
| 4   | Do the work         | **your own** HTTP step, with your own credentials | whatever the action is                                                | the outcome: succeeded, failed, or not known    |
| 5   | Report              | `POST /v1/actions/{action_id}/result`             | `execution_token`, `outcome`, `cost`                                  |                                                 |
| 6   | Read the receipt    | `GET /v1/actions/{action_id}/receipt`             | none                                                                  | the receipt, to store or to show                |

Base URL `https://api.levyrail.com` (the mock: the URL it prints). Money is always a **string** of
micro-units (`"250000"` is 0.25) and never a number: in a tool that turns text into numbers, quote
it. A `cost` is `{ "state": "unknown" }` or `{ "state": "reported", "items": [ { "provider_id",
"provider_request_id", "amount_micros" } ] }`; say `unknown` when you do not know, and it shows as
pending, never 0.

After step 1 branch on `policy.decision`:

- `ALLOW`: go on to step 3.
- `REQUIRE_APPROVAL`: repeat step 2 (with a delay of your choosing, not tighter than a few seconds)
  until `status.authorization` is `AUTHORIZED` (go on), or `REJECTED`, `EXPIRED`, `CANCELLED` or
  `INVALIDATED` (stop). A `429` carries `Retry-After`: wait that long.
- `DENY`: stop. It is final; a new proposal is a new action.

## The Idempotency-Key

Steps 1, 3 and 5 take `Idempotency-Key: "<text>"` **with the quotes** (an RFC 9651 string: 1 to 255
printable ASCII characters, no `"` or `\` inside). It must be the **same each time that one step runs
again** and **different for another action or another step**: build it from something that does not
change when the tool retries the step (the run or execution id) plus the name of the step, for
example `"run-8841:propose"`. Not a timestamp, not a random value made inside the step.

Then a retry after a timeout, or the tool's own replay of a failed run, gets the first answer back
instead of making a second action. The same key with another body is `409 idempotency_key_mismatch`.

## What a tool must never repeat

- **Step 4, the work.** Turn off the tool's automatic retry or replay for it. If it timed out and you
  do not know whether it worked, go to step 5 with `"outcome": "unknown"` and **do not repeat it**;
  Levyrail leaves the action `UNKNOWN` for a person (or your read-only check) to settle. A failed
  action is retried as a **new proposal**.
- A step with no `Idempotency-Key` that changes something (a cancel): if it gets no answer, read the
  action with step 2 instead of sending it again.

## Making it verifiable

A result you report is **your word**: the receipt says `self_reported`. To let Levyrail check it from
outside, name a public URL in the proposal (`payload.verification`, spec §4.11); only a passing
independent read produces `verified`.

## LangChain

[`templates/langchain`](../../templates/langchain) has the same three tools as the MCP server as
LangChain tools (`propose_action`, `check_budget`, `get_receipt`), built on the Python SDK; it is
run with `pytest templates/langchain` from the repository root.

## Try it without the real API

The mock API of the contract tests speaks the same routes (propose, approve, token, report, receipt)
and holds every answer to the OpenAPI document:

```sh
pnpm exec tsx tests/contract/mock/cli.ts            # prints: listening http://127.0.0.1:<port>
# keys: lr_test_agent_<8+ letters or digits> to propose and report, lr_test_human_<8+> to approve
```

Approve with `POST /v1/approvals/{action_id}/decision`, body `{ "decision": "approve",
"snapshot_hash": "<from step 1>" }`, using the human key. The mock keeps everything in memory and
forgets it when stopped; it is not the API.
