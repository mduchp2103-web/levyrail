# Quickstart: one agent action, from proposal to receipt

Levyrail sits between an AI agent and the thing the agent wants to do. The agent **proposes** an
action, a policy and a person decide, the agent **does it itself** with a one-time token, and
Levyrail records what happened as one receipt. This page takes you through the whole path with
`curl`; [the same steps in Python](../../sdks/python/README.md). It is a reading guide: the contract is [`docs/api-spec-v1.md`](../api-spec-v1.md) and
[`apps/api/openapi.json`](../../apps/api/openapi.json); where they differ, they win.

> **Status.** Every route below is marked in the spec: `implemented` runs today, `planned` is
> specified and ships with its ticket (a dashboard route stays `planned` until its dependency is
> wired, api-spec §0). Until a route ships, the call answers `404 not_found`. A route's status is the `x-levyrail-status` field of its
> OpenAPI operation. After the `api-v1-freeze` tag a route's shape only grows (additive changes),
> so the calls on this page keep working.

## What you need

- An **agent key** (`lr_test_…` while you try things, `lr_live_…` in production) and a **human
  key or a browser session** for the approver. Both are made in the dashboard after signing in
  with an e-mail link; the secret is shown once ([spec §6.4](../api-spec-v1.md)).
- An account for the real API: accounts open at launch ([early access](https://levyrail.com/early-access)).
  The contract mock below needs none.
- `curl`, `jq` (it reads values out of an answer) and a way to make a UUID for `Idempotency-Key`.

```sh
export LEVYRAIL_BASE_URL=https://api.levyrail.com
export LEVYRAIL_API_KEY=lr_test_xxxxxxxx_...        # the agent key; never commit it
```

`LEVYRAIL_BASE_URL` is the API's origin without `/v1`: the calls below write `/v1` themselves, and the
SDKs, which take the same three names in their examples, add it too.

### Try it first on the contract mock

With no account and no network, the contract mock answers the routes of steps 1 to 6 in their real
shapes. It keeps everything in memory and has one org. It does not run the `http_check` of step 5,
so the receipt of a reported action is `self_reported`. It is not the API.
From this repository (Node.js 24 and pnpm 10, see the [README](../../README.md)):

```sh
pnpm install                     # once
pnpm exec tsx tests/contract/mock/cli.ts
# listening http://127.0.0.1:PORT
# agent key lr_test_agent001_...
# human key lr_test_human001_...
```

In a second terminal, use what it printed in place of the two lines above (the address as it is,
without `/v1`). The human key stands for the person who approves, in step 2:

```sh
export LEVYRAIL_BASE_URL=http://127.0.0.1:PORT
export LEVYRAIL_API_KEY=lr_test_agent001_...        # the agent key
export LEVYRAIL_HUMAN_KEY=lr_test_human001_...      # the human key: it approves in step 2
# No `uuidgen` (a minimal Linux image, Windows)? This does the same:
command -v uuidgen >/dev/null || uuidgen() { node -p "crypto.randomUUID()"; }
```

The mock's default decision is `REQUIRE_APPROVAL`, so step 2 is what a first run meets. Start it with
`--decision ALLOW` to skip step 2 (step 1 then answers `ALLOW`), or `--decision DENY` to see a refusal.

The `date -u -d "+1 day"` in step 1 is GNU `date`; on macOS write `date -u -v+1d +%Y-%m-%dT%H:%M:%SZ`.

Every call sends `Authorization: Bearer $LEVYRAIL_API_KEY`. Every route that **creates** something also sends
`Idempotency-Key: "<uuid>"` (quotes included, an RFC 9651 string), so that a retry after a timeout
cannot do it twice.

## 1. Propose the action

The agent says what it is about to do, and what it expects that to cost. Here: one HTTP request.

```sh
curl -sS "$LEVYRAIL_BASE_URL/v1/actions" \
  -H "Authorization: Bearer $LEVYRAIL_API_KEY" \
  -H "Idempotency-Key: \"$(uuidgen)\"" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "http.request",
    "payload": {
      "method": "POST",
      "url": "https://api.example.com/v1/orders",
      "summary": "Create order 1234 for ACME"
    },
    "estimate": { "amount_micros": "250000", "currency": "USD" },
    "expires_at": "'"$(date -u -d "+1 day" +%Y-%m-%dT%H:%M:%SZ)"'"
  }'
```

`expires_at` is the end of the approval offer: after now and at most 7 days away. The answer
(`201`) holds `action_id`, `snapshot_hash` and the policy decision: `ALLOW` (go on),
`REQUIRE_APPROVAL` (a person must approve) or `DENY` (final: the action exists, nothing is
reserved, and its receipt says which rule decided). Money is always a **string** of micro-units
(`"250000"` is 0.25), never a JSON number.

The next steps use two values of that answer. Save the answer as `action.json` (add `-o action.json` to
the call), then set them:

```sh
export ACTION_ID=$(jq -r .action_id action.json)
export SNAPSHOT_HASH=$(jq -r .snapshot_hash action.json)
```

Nothing about the tenant is in the body: who you are comes from the key, never from what you send.

## 2. Get it approved

With `REQUIRE_APPROVAL`, a person opens the dashboard, reads the summary, the target and the
estimate, and approves **the exact `snapshot_hash`** they were shown. If the action changes before
it runs, the approval no longer matches and the action becomes `INVALIDATED`.

Without the dashboard (on the mock, or from a script), a **human key** approves the hash that step 1
returned:

```sh
curl -sS -X POST "$LEVYRAIL_BASE_URL/v1/approvals/$ACTION_ID/decision" \
  -H "Authorization: Bearer $LEVYRAIL_HUMAN_KEY" -H "Content-Type: application/json" \
  -d '{ "decision": "approve", "snapshot_hash": "'"$SNAPSHOT_HASH"'" }'
```

`201` means it is recorded (`200` for the same decision again). An agent key cannot do this: it never
holds `approvals:decide`.

Read `GET $LEVYRAIL_BASE_URL/v1/actions/{action_id}` for `status.authorization`. To find the ones still
waiting, list your own actions with `GET $LEVYRAIL_BASE_URL/v1/actions?authorization_status=PENDING`: newest
first, at most `limit` (default 25) per page, and `next_cursor` leads to the next page
([spec §4.8](../api-spec-v1.md)). An agent key lists only its own agent's actions (a sandbox key its
sandbox ones); a person's key lists the org's. A `429` carries `Retry-After`; wait that long.

## 3. Ask for permission to execute

Only an `AUTHORIZED` action gets a token, and only once, ever:

```sh
curl -sS -X POST "$LEVYRAIL_BASE_URL/v1/actions/$ACTION_ID/execution-token" \
  -H "Authorization: Bearer $LEVYRAIL_API_KEY" -H "Idempotency-Key: \"$(uuidgen)\""
```

The answer (`201`, or `200` with the same token on a replay) holds `execution_token` and `expires_at` (ten minutes at most). A deployment may lower that
cap (`LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS`, 1 to 600) and never raise it; an optional body
`{ "ttl_seconds": 1 to 600 }` asks for less, and the server gives the smaller of the two. The token is a bearer
secret for one report: keep it out of logs. Step 5 uses it: put the call in
`export TOKEN=$(curl ... | jq -r .execution_token)`. The amount held at proposal now starts to count as
pending against your budget; `GET $LEVYRAIL_BASE_URL/v1/budget` shows what is left. If the token expires
before you report, the action becomes `UNKNOWN`: Levyrail never guesses that it failed.

## 4. Do the work yourself

Levyrail never makes your request: you do, with your own credentials. If you do not know whether
it worked (a timeout, a crash), **do not repeat it**; go to step 5 and say `unknown`.

## 5. Report the result

```sh
curl -sS "$LEVYRAIL_BASE_URL/v1/actions/$ACTION_ID/result" \
  -H "Authorization: Bearer $LEVYRAIL_API_KEY" -H "Idempotency-Key: \"$(uuidgen)\"" \
  -H "Content-Type: application/json" \
  -d '{
    "execution_token": "'"$TOKEN"'",
    "outcome": "succeeded",
    "cost": { "state": "reported", "items": [
      { "provider_id": "stripe", "provider_request_id": "req_8Zk2", "amount_micros": "8341" }
    ] }
  }'
```

The answer is `201` (`200` on a replay) with, among others, `execution_status`, `evidence_level` and `cost`. `outcome` is `succeeded`, `failed` (it was **not** applied) or `unknown`. A report is **your
word**: the receipt shows `evidence_level: "self_reported"`, never `verified`. To make it
verifiable, name a public URL the proposal can be checked at (`payload.verification`): Levyrail
reads it anonymously from outside after you report, and only a passing independent read produces
`verified`. Its shape, in the `http.request` payload of step 1:

```json
"verification": {
  "check": "http_check",
  "url": "https://www.example.com/orders/42",
  "expect": { "status": 200, "body_contains": "Order 42 shipped" }
}
```

`check` is always `"http_check"`; `url` is https on a public host name (no IP address, no `localhost`), with no query string, user name or fragment; `expect.status` is one
code from 200 to 299; `body_contains` (1 to 256 characters) and `body_sha256` (64 lowercase hex characters) are optional. Any other key, or a value outside these, is refused with
`422 invalid_payload` before anything is created.

A cost is counted once per `provider_request_id`: the same item in another action's report comes
back as `"status": "duplicate"`. A second report of the same action with a new key is
`409 result_already_reported`. Pending cost is never shown as 0: until you report one, the receipt says
`pending`.

## 6. Read the receipt

```sh
curl -sS "$LEVYRAIL_BASE_URL/v1/actions/$ACTION_ID/receipt" -H "Authorization: Bearer $LEVYRAIL_API_KEY"
```

The answer is `200`. One document with four separate answers: **authorization** (who decided, what they saw),
**execution** (what the agent reported), **verification** (what Levyrail read back itself) and
**cost** (estimated, reserved, metered and reconciled, each its own value). A person can open the
receipt and, if it is verified, publish a link that anyone can read: the publication call
(`POST /v1/actions/{id}/publication`, signed-in session), the public page
(`GET /public/receipts/{public_id}`, no credential) and the dashboard's control on the receipt page
are implemented.

## Retrying, and what not to retry

- A `GET` can always be repeated. A `POST` with an `Idempotency-Key` can be repeated with **the
  same key and body** after a network error, a timeout or an answer with `retryable: true`;
  you get the first answer back.
- A `409 idempotency_key_mismatch` means the key was used for a different body: use a new key.
  A proposal's `expires_at` is not compared: a replay that changes only it gets the first answer.
- A `429` carries `Retry-After` (whole seconds, or an HTTP date): wait that long, never less, and if
  you cannot read it do not retry on your own.
- **No answer is an unknown outcome**, with a key or without: after a timeout or a dropped
  connection on a `POST` the server may have done it. With a key, repeat it later with **that same
  key** (the server answers with what it already made, never a second action); without one, read
  the result (`GET /v1/actions/{id}`) instead of repeating it. The same goes for a `5xx` from a
  proxy with no problem body, and for an answer you cannot read.
- Never repeat the _work_ after an `unknown`. A failed action is retried as a **new proposal**.

All errors are `application/problem+json` with a stable `code`; see
[spec §1.7](../api-spec-v1.md) for the list.

## Where to go next

- The full list of routes and their status: [spec §2](../api-spec-v1.md).
- Giving a model the tools to propose and read (Anthropic, OpenAI):
  [function calling](function-calling.md).
- Connecting a read-only key so receipts can be verified: [connectors](connectors.md).
- Paying with x402 under a wallet limit ([x402](x402.md); live except the receipt's `x402` block)
  and VAT information on a receipt ([vat](vat.md); partly implemented, not live).
- Approving or rejecting from Slack ([slack](slack.md); partly implemented, not live).
- Policies (what is allowed without a person) and the kill switch: spec §4.5 and §4.6.
- The SDKs for TypeScript ([`packages/sdk-ts`](../../packages/sdk-ts/README.md)) and Python
  ([`sdks/python`](../../sdks/python/README.md)) and the n8n node
  ([`integrations/n8n`](../../integrations/n8n/README.md)) cover every agent call of steps 1 to 6
  with its retry rule (the SDKs also the approval of step 2; the n8n node does not approve, and no
  client has the publication call); the MCP server ([mcp-server](mcp-server.md)) offers seven tools (propose, budget,
  receipt, status, list, report, undo). They live in this repository: none is published
  to npm or PyPI yet. The n8n package is not published either; in a local n8n 2.x it loads and
  the Levyrail node's propose, get and budget calls ran against the contract mock, not a live
  account (status in its [README](../../integrations/n8n/README.md)).
