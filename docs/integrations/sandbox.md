# Sandbox keys

> **Status: implemented on `main`** ([ADR-014](../adr/ADR-014-sandbox-key-and-sandbox-action.md),
> [spec §4.16](../api-spec-v1.md)). A signed-in person creates a sandbox key with
> `POST /v1/api-keys` or with the sandbox box on the dashboard's API keys page. Listed keys, and
> the status, receipt and policy preview of its actions, carry `sandbox: true`, and the dashboard
> labels those actions SANDBOX. A sandbox receipt can never be made public (spec §6.6): the
> publication call refuses it, and the public page read (`planned`) never shows one.

A sandbox key lets you run the whole flow (propose, approve, token, report, receipt) without
touching your real budget.

## What a sandbox key is

A sandbox key is an agent key with a sandbox mark. You choose the mark when you create the key, in
a signed-in session, and it never changes after that. A person's key cannot be a sandbox key.

Every action proposed with a sandbox key is a sandbox action. The mark comes from the key, never
from the request: a `sandbox` field in an action's body is an unknown field (`400`).

A sandbox key is not an `lr_test_` key and not a trial key. A key can be both a trial key and a
sandbox key. Its prefix says nothing about the sandbox. It counts toward your key limit.

## Create one

With a signed-in session, the same call as for any agent key, with one more field:

```
POST /v1/api-keys
{ "kind": "agent", "agent_name": "my-agent", "sandbox": true }
```

## What is different

- **Budget.** The cost hold goes to your org's sandbox budget, never to the real one. The sandbox
  budget is made on the first sandbox hold in a currency. Its limit is the server setting
  `LEVYRAIL_SANDBOX_BUDGET_MICROS` (default 1 000 000 micro-units), and you cannot edit it. When it
  is used up, the next sandbox proposal is refused with the same error as a real budget.
- **Real numbers stay real.** `GET /v1/budget`, the monthly report and the anomaly scan skip
  sandbox rows. No budget or anomaly alert is sent for sandbox actions.
- **Isolation by key kind.** A sandbox key sees only sandbox actions, and a real key only real
  ones, even for the same agent. For an action of the other kind you get the same `404` as for an
  action that does not exist (token, report, result, cancel, status, receipt, replay; spec
  §4.16). `GET /v1/actions` with a sandbox key lists only its sandbox actions. The same
  `Idempotency-Key` under the two keys makes two actions.
- **Approval in the dashboard only.** No chat prompt is sent for a sandbox action.
- **Receipt.** It says `sandbox: true`, and it cannot be made public: `POST
/v1/actions/{id}/publication` with `"public": true` is `409 sandbox_receipt_not_public` and
  writes nothing (spec §6.6).

## What stays the same

Policy, the kill switch, the rate limit and the daily action quota apply as for a real key. The
token, the report and the cost states work as usual. The `http_check` of the action's plan still
runs: one anonymous `GET`. `VERIFIED` still needs stored evidence.

## What a sandbox key cannot do

- Propose any type but `http.request` and `custom.*`. Every other type, managed types, connector
  types and `x402.payment` included, is `422 sandbox_type_unsupported` and writes nothing.
- Open a workflow (the same refusal, once the route leaves `internal`: no key reaches it today).
- Make Levyrail call your site or a provider for you: a sandbox action is delegated, and the
  worker never dispatches it.

**Your own call is real.** In delegated mode your agent does the work with its own credential. The
sandbox mark does not stop that call or undo its effect. Point your agent at a test target.
