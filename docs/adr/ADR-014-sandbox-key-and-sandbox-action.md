# ADR-014 — The sandbox key and the sandbox action

- Status: **Accepted** (C1, 9/12/2026; C4 "No blocking findings" at e511b3fe, #1120)
- Date: 2026-12-09
- Ticket: debut feature 5 (F5), sandbox half
- Spec: `docs/debut/f5-sandbox-replay-spec.md` §1, §3, §8 (founder decisions, #278 7434341657);
  `docs/debut/f3b-f5-db-interfaces-spec.md` B.2, B.3. The decisions below were posted on #278
  (7560707234) before this text.
- Amends: `f3b-f5-db-interfaces-spec.md` B.2 items 3, 4 and 7 (isolation, budget, receipt cost),
  which cannot stand as written (§1). ADR-007's token and ADR-006's cost block are **not** changed.
- Read with: ADR-005 §2.9, §2.10, §10 (keys, quota, trial), ADR-006 (budget and cost), ADR-007
  (delegated execution and the token), ADR-010 (redacted receipt), ADR-013 (chat approval).
- No code before this ADR is accepted (hard rule 8). It adds a receipt field and a key property.

## 1. Context

F5 §1 promises a new customer a way to run the whole flow (propose, approve, token, report,
receipt) with a **sandbox key**: its actions are marked, never touch the real Levyrail budget,
never reach a managed target, and are labelled SANDBOX. In delegated mode the customer executes,
so Levyrail cannot and does not promise that the customer's own call has no effect.

B.2 proposed the database half. Checked against `main`, three of its points do not hold:

- **"A sandbox action reserves nothing."** `issue_execution_token` refuses an action with no hold,
  `execution_tokens.reservation_id` is `NOT NULL`, and the token's MAC binds the reservation. An
  action with no hold can get no token, so the flow the sandbox exists to show would stop at its
  third step, or ADR-007's token would have to change for a trial feature.
- **Receipt cost `{ state: "not_applicable" }`.** `CostV1` has no such top-level state; it would
  be a second meaning of the cost block (ADR-006) for one flag.
- **Isolation by trigger on the action alone.** Today the token, report and replay paths match the
  **agent** (`k.agent_id = a.agent_id`, `findOwnedAction`, the unique
  `(org_id, agent_id, idempotency_key)`). An agent may hold a real key and a sandbox key; a check
  only at insert would let its sandbox key take a token for its real action.

Two more facts: a trial is `api_keys.expires_at` (ADR-005 §10), not a flag, and an `lr_test_` key
only means "not production" (ADR-005 §2.9). Neither is the sandbox.

## 2. Decision

### 2.1 Two flags, set once, never from a body

- `api_keys.sandbox boolean NOT NULL DEFAULT false`. Agent keys only
  (`CHECK (NOT sandbox OR agent_id IS NOT NULL)`). Immutable: `guard_api_keys` (0070) lists it.
  It is chosen when the key is made, by a person's session, and shown wherever the key is listed.
- `actions.sandbox boolean NOT NULL DEFAULT false`. Immutable (`guard_actions`, 0024, covers a new
  column). A trigger on insert requires `actions.sandbox` to equal the `sandbox` of the action's
  `api_key_id`, and `false` when `api_key_id` is null (older rows).
- The propose functions copy the flag from the **verified key** (`VerifiedApiKey.sandbox`, and the
  agent principal carries it). `sandbox` in a request body stays an unknown field (`400`).
- A key may be a trial key and a sandbox key; the two are independent (B-Q4). The key prefix is
  not changed and says nothing about the sandbox.
- A sandbox key counts toward the same key limits as any agent key (`LEVYRAIL_FREE_MAX_KEYS`,
  ADR-005 §2.9).

### 2.2 The hold: a sandbox budget, not "no hold"

- `budgets.sandbox boolean NOT NULL DEFAULT false`; the unique key becomes
  `(org_id, currency, period, sandbox)`. An org has at most one sandbox budget per currency.
- The sandbox budget is made on the first sandbox hold in that currency, by a `SECURITY DEFINER`
  function for the caller's own org. Its limit is `LEVYRAIL_SANDBOX_BUDGET_MICROS` (bigint
  micro-units, read by the server from the environment; never a body field, hard rules 1 and 16).
  Nobody edits it through the API in version 1.
- **The guard (a trigger on `cost_reservations`):** a reservation's budget is a sandbox budget
  **exactly when** the action of its operation is a sandbox action. A reservation whose operation
  has no action (a model call) may not use a sandbox budget. So a sandbox key cannot move a real
  budget, and a real key cannot spend the sandbox one, whatever the caller code does.
- Everything after the hold runs unchanged: token, report, metered and reconciled cost, release.
  A sandbox budget that is used up refuses the next sandbox proposal with the same error as a
  real one, and follows the same period rule. That the limit comes back each period is intended:
  the trial is bounded per month, not for ever.
- **Reads of the real budget skip the sandbox row:** `readBudget` and `GET /v1/budget`, the
  monthly report (`readMonthlyReport`), and every anomaly rule (`scan_org_anomalies`). No sandbox
  amount is ever added to a real amount. No alert, e-mail or chat message about a budget or an
  anomaly is ever sent for the sandbox budget or a sandbox action.

### 2.3 Isolation is per key kind

A key sees the actions of its own kind only. Besides the agent match, each of these also requires
`key.sandbox = action.sandbox`, and answers the same generic `404` as for a foreign action when it
does not hold: the execution token, the report, the result read, cancel, `findOwnedAction`, the
idempotency replay, and **every other route an agent key can call with an action id**, now or
later. The rule is the property, not this list: a sweep test (§5) calls each such route with an
action of the other kind, so a route added without the check fails it. The unique key of a proposal becomes
`(org_id, agent_id, sandbox, idempotency_key)`, so the same `Idempotency-Key` under a real and a
sandbox key of one agent makes two actions and never replays one for the other.

A person's session reads both kinds; every row and every receipt says which. RLS is unchanged:
the new columns live on tables that already have it, and tenant scope is untouched.

### 2.4 Which actions a sandbox key may propose (version 1)

`http.request` and `custom.*` only (B-Q5: delegated only). For a sandbox key, every other type is
`422 sandbox_type_unsupported` and writes nothing:

- `cms.publish_post` and any managed type: a managed sandbox needs a sandbox mark on the site and
  a worker guard; that is a later ADR. Until then a sandbox action is never dispatched by the
  worker.
- `x402.payment`: it would touch the wallet limits (ADR-009).
- the connector types (Stripe, Shopify, Notion, Search Console, …): their verification spends the
  "evidence used once" key of a real provider object.

### 2.5 What Levyrail still does for a sandbox action

- Policy, the kill switch, the rate limit and the daily action quota apply as for a real key
  (B-Q2). A sandbox is a place to try the policy, so the policy must be the real one.
- Approval works as for a real action, **in the dashboard only**: no chat prompt (ADR-013) is
  offered for a sandbox action, so nobody is paged for a trial.
- The planned `http_check` runs: one bounded anonymous GET, as for a real action. It is what the
  customer wants to see, and it is the same read Levyrail would make for a real action.
- Events are the ordinary append-only events, written with the state change (hard rule 3).
- The policy preview (F5 §2) includes sandbox actions and marks each row (B-Q3).

### 2.6 The receipt

- `sandbox: boolean`, **always present**, on the receipt (`ReceiptV1`). `true` means: proposed
  with a sandbox key; the cost block is counted against the sandbox budget; Levyrail itself made
  no managed call. It does **not** say the customer's own call had no effect.
- **A sandbox receipt cannot be made public** (ADR-010): publishing it is
  `409 sandbox_receipt_not_public` and writes nothing, and the public read never returns a
  sandbox action. A third party who reads `VERIFIED` and a cost block on a public page would not
  notice a flag. So `PublicReceiptV1` is unchanged, and every public receipt is of a real action.
- Every other field keeps its meaning. The cost block has its normal shape and states (ADR-006);
  its amounts are sandbox amounts. `VERIFIED` still needs stored evidence (hard rule 6).
- Every list that returns actions (dashboard, preview) carries the flag, and the web labels it.

### 2.7 Order of work

1. This ADR (C4 reviews it).
2. C1: one migration (columns, guards, triggers, the changed functions) and the db wrappers;
   interfaces posted on #278 first.
3. C3: contract and api-spec (`sandbox` on the key, the receipt, the preview row; the problem codes
   `sandbox_type_unsupported` and `sandbox_receipt_not_public`). C2: `sandbox: true` on
   `POST /v1/api-keys` and the SANDBOX label in the web.

## 3. Rejected

- **No hold for a sandbox action.** Needs a token without a reservation: a change of ADR-007 and
  of `execution_tokens` for a trial feature, and a second code path in the most guarded function.
- **A hold on the real budget, released at once or marked.** The real budget would move, if only
  for a moment, and one missed release is a customer's blocked budget.
- **A separate sandbox org.** Clean isolation, but the policy, agents and approvers the customer
  wants to try are in the real org; copying them makes the trial unlike the real thing.
- **`sandbox` as a body field or a header.** Tenant scope and its like come from the credential
  (hard rule 2); a field would let any real key mark an action as free.
- **Using `lr_test_` or the trial for it.** Both already mean something else.
- **A cost state `not_applicable`.** A second meaning for the cost block.

## 4. Effect on the hard rules

- Rule 1 (money): the sandbox limit is bigint micro-units from the environment.
- Rule 2 (tenant scope): unchanged; the flag comes from the credential. Two-tenant tests as in §5.
- Rule 3 (events): unchanged.
- Rule 6 (verification): unchanged; a sandbox receipt is `VERIFIED` only with evidence.
- Rule 7 (cost): the four values keep their meaning; sandbox and real amounts are never summed.
- Rule 8: this ADR comes before the migration and the contract.
- Rule 16: no single-org assumption; the limit is configuration.

## 5. Acceptance tests (written first; two tenants A and B, two sites each, a real and a sandbox key of one agent in each)

- A sandbox key's action has `sandbox = true`; its hold is on the sandbox budget; the real
  budget's reading is the same before and after propose, token, report and cost.
- A reservation of a sandbox action on a real budget, and of a real action on a sandbox budget, is
  refused by the database when inserted directly.
- The sandbox budget is made once under concurrent first proposals, with the configured limit.
- A's sandbox key gets `404` for a token, a report, a result and a cancel of A's real action, and
  of B's sandbox action; A's real key the same for A's sandbox action. The `404`s are identical.
- **Sweep** (like `tenant-leak`): every route of the OpenAPI document that an agent key may call
  and that takes an action id is called with an action of the other kind and gives that same
  `404`; the list of routes is read from the document, not written in the test.
- One `Idempotency-Key` under the real and the sandbox key of one agent gives two actions.
- `sandbox` in a body is `400`. Neither column can be updated. A human key cannot be a sandbox
  key.
- A sandbox key proposing `cms.publish_post`, `x402.payment` or a connector type gets
  `422 sandbox_type_unsupported`; row counts are unchanged.
- No chat prompt is offered for a sandbox action that needs approval; the dashboard approval works.
- The monthly report and the anomaly scan count no sandbox action; the preview lists it, marked.
- The receipt says `sandbox: true` for a sandbox action and `false` for every other, old rows
  included. Publishing a sandbox receipt is `409 sandbox_receipt_not_public` and writes nothing;
  the public read of a sandbox action is the same `404` as for an unpublished one.
- No budget alert and no anomaly alert is written or sent after sandbox actions that would raise
  one on a real budget.
