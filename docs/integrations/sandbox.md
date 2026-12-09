# Sandbox keys

> **Status: coming.** You cannot create or use a sandbox key through the API yet. On `main` today
> is the database side of [ADR-014](../adr/ADR-014-sandbox-key-and-sandbox-action.md): a key can
> carry the sandbox mark, its actions carry it, their cost holds go to a separate sandbox budget,
> and the real budget reads skip them. Coming: creating a sandbox key with `POST /v1/api-keys`
> (pull request #1138), the routes reading the key's mark (#1145), the `sandbox` field on the
> receipt and on listed keys, the problem codes `sandbox_type_unsupported` and
> `sandbox_receipt_not_public` in the API, and the SANDBOX label in the dashboard. This page says
> what the feature will do.

A sandbox key lets you run the whole flow (propose, approve, token, report, receipt) without
touching your real budget.

## What a sandbox key is

A sandbox key is an agent key with a sandbox mark. You choose the mark when you create the key, in
a signed-in session, and it never changes after that. A person's key cannot be a sandbox key.

Every action proposed with a sandbox key is a sandbox action. The mark comes from the key, never
from the request: a `sandbox` field in an action's body is an unknown field (`400`).

A sandbox key is not an `lr_test_` key and not a trial key. A key can be both a trial key and a
sandbox key. Its prefix says nothing about the sandbox. It counts toward your key limit.

## Create one (coming)

With a signed-in session, the same call as for any agent key, with one more field:

```
POST /v1/api-keys
{ "kind": "agent", "sandbox": true, ... }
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
  action that does not exist (token, report, result). The same `Idempotency-Key` under the two
  keys makes two actions.
- **Approval in the dashboard only.** No chat prompt is sent for a sandbox action.
- **Receipt.** It will say `sandbox: true`, and it cannot be made public
  (`409 sandbox_receipt_not_public`).

## What stays the same

Policy, the kill switch, the rate limit and the daily action quota apply as for a real key. The
token, the report and the cost states work as usual. The planned `http_check` still runs: one
anonymous `GET`. `VERIFIED` still needs stored evidence.

## What a sandbox key cannot do

- Propose any type but `http.request` and `custom.*`. Every other type, managed types, connector
  types and `x402.payment` included, is `422 sandbox_type_unsupported` and writes nothing.
- Open a workflow (the same refusal).
- Make Levyrail call your site or a provider for you: a sandbox action is delegated, and the
  worker never dispatches it.

**Your own call is real.** In delegated mode your agent does the work with its own credential. The
sandbox mark does not stop that call or undo its effect. Point your agent at a test target.
