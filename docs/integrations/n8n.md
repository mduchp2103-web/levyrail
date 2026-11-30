# Levyrail node for n8n (LEV-017)

An n8n node that lets a workflow **ask before an agent acts**: it proposes an action, asks for
permission to execute it, reports what happened and reads the receipt. It is a thin, declarative
layer over the public API ([`docs/api-spec-v1.md`](../api-spec-v1.md)): every operation is one
request, nothing is computed in the node. The package is
[`integrations/n8n`](../../integrations/n8n) (`n8n-nodes-levyrail`, no dependencies).

> **Status.** Version 0, written against the OpenAPI document and checked against it by
> `tests/contract/n8n.test.ts`; it has not yet been loaded into a running n8n. Until the routes it
> calls ship (spec §2: `planned` routes answer `404 not_found`), use a local stack.

## Credentials

**Levyrail API**: an **agent key** (`lr_test_…`, `lr_live_…`) and the base URL (default
`https://api.levyrail.com`). The key is sent as `Authorization: Bearer …` and decides the tenant:
nothing in the node takes an organisation, a client or an agent. Give the key the scopes the
workflow needs and no more. The credential test calls `GET /v1/usage`.

## Operations

| Resource | Operation               | Request                                 | Notes                                                                                                |
| -------- | ----------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Action   | Propose                 | `POST /v1/actions`                      | type, payload (JSON), estimate in micro-units **as a string**, currency, expiry. Nothing is executed |
| Action   | Get                     | `GET /v1/actions/{id}`                  | status of the three axes                                                                             |
| Action   | Get Many                | `GET /v1/actions`                       | optional authorization status and limit                                                              |
| Action   | Get Receipt             | `GET /v1/actions/{id}/receipt`          | decision, approval, execution, verification, cost                                                    |
| Action   | Request Execution Token | `POST /v1/actions/{id}/execution-token` | only an authorised action, and only once                                                             |
| Action   | Report Result           | `POST /v1/actions/{id}/result`          | token, outcome (`succeeded`, `failed`, `unknown`), cost (JSON)                                       |
| Action   | Cancel                  | `POST /v1/actions/{id}/cancel`          | never retried by itself                                                                              |
| Budget   | Check                   | `GET /v1/budget`                        | limit, spent, held, available; a pending amount is never 0                                           |

**Not in the node, on purpose:** approving or rejecting an action, resolving an unknown outcome,
policy, the kill switch, keys, the account. A workflow that could approve its own action would make
the control meaningless; approval is a person's, in the dashboard.

## A workflow that asks first

1. **Levyrail › Propose** with the request the workflow is about to make.
2. An **IF** on `policy.decision`: `ALLOW` goes on; `DENY` stops; `REQUIRE_APPROVAL` waits for a
   person (poll **Get** until `status.authorization` is `AUTHORIZED`).
3. **Levyrail › Request Execution Token**.
4. The workflow's own **HTTP Request** (with its own credentials; Levyrail never makes it). If you
   do not know whether it worked, **do not repeat it**: report `unknown`.
5. **Levyrail › Report Result** with the token, the outcome and the cost.
6. **Levyrail › Get Receipt**.

## Retries and idempotency

The three routes that create something (Propose, Request Execution Token, Report Result) send an
`Idempotency-Key`: by default `"<execution id>:<node id>:<item index>"`, so n8n's own retry of a
failed node sends the **same** key and cannot create a second action; another item or another
node gets another key. In a **manual test run** the execution id is the same every time, so a
second run replays the first answer (or says `idempotency_key_mismatch` if the input changed): set
the **Idempotency Key** field to something of your own to change that. A key is printable ASCII (1 to 255
characters); a quote or a backslash in it is escaped for you.

Cancel has no key and must not be retried automatically: if a Cancel node fails without an answer,
read the action with **Get** instead of repeating it (spec §1.8). The same goes for a Propose that
fails without an answer and was **not** given an Idempotency Key of your own: it may exist. Repeat
the node with the same key (the default key is the same on n8n's own retry), never a new one.

An **Action ID** is a UUID. Anything else (`..`, `a/b`, `x?y=1`) is sent as the fixed word
`not-a-uuid`, so an id cannot make a node call another route. The API never redirects: if the base
URL of the credential ever answers with a redirect, it is the wrong URL, and n8n's HTTP client
(which follows redirects by default) would carry the key to wherever it points. Use the API's own
`https://` address.

## Money

An amount is a **string of digits in millionths** of the currency (`250000` is 0.25), never a
decimal number: the node has no number field. A cost to report is JSON with strings too:
`{ "state": "reported", "items": [{ "provider_id": "stripe", "provider_request_id": "req_8Zk2", "amount_micros": "8341" }] }`.
`{ "state": "unknown" }` is the honest report when you do not know; an unknown amount is shown as
pending on the receipt, never as 0.

## Build

```sh
pnpm exec tsc -p integrations/n8n/tsconfig.build.json   # from the repository root: CommonJS to dist/
cp integrations/n8n/src/nodes/Levyrail/levyrail.svg integrations/n8n/dist/nodes/Levyrail/
```

The package's own `npm run build` does the same where TypeScript is installed.
