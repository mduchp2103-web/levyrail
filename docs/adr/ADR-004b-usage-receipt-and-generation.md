# ADR-004b — Usage ledger, exact amounts on the receipt, operator decisions and the generation step

- Status: accepted (Brief 33-A, 26/11/2026)
- Amends: ADR-004 §1 (receipt amounts), ADR-004a §2–§3 (evidence for METERED/RECONCILED,
  spent), docs/lev-002/api-spec.md §2 and §4.2 (one new route; fractional amounts)
- Context: docs/lev-004/spec.md §3–§5, ADR-004a §6–§7, blueprint §3 step 2

## Context

Main now has budgets (0017), model operations capped at the documented ceiling (0018),
reservations with the reserve step (0019) and the cost axis (0020), whose `PENDING → METERED`
and `METERED → RECONCILED` are refused until their evidence exists. The gateway meters exact
rational amounts (ADR-004a §7). Four questions remain open before code:

1. Where usage and cost entries are stored, and how "once per provider request id" is enforced.
2. How a fractional exact amount appears on a receipt: api-spec §4.2 has integer micro strings,
   and ADR-004a §7 forbids any fractional value on a receipt until an ADR decides.
3. Who may settle an unknown outcome, and how that decision is recorded.
4. Which route and which step start content generation (blueprint §3 step 2 has no route yet).

## Decision

### 1. Usage and cost entries (migration 0022)

- `usage_records` (tenant table, append-only): `operation_id`, `provider`,
  `provider_request_id`, `input_tokens`, `output_tokens`, `recorded_at` (only the priced
  dimensions: any other dimension is refused upstream as `unpriced_usage`, #146). One usage per
  operation. **Unique `(provider,
provider_request_id)`**: a duplicate or late delivery of the same usage inserts nothing. If the
  numbers differ from the stored row, the write path records a `usage_mismatch` alert event and
  changes nothing else.
- `cost_entries` (tenant table, append-only): `operation_id`, `kind` (`metered` | `reconciled`
  | `adjustment` | `overage`), `amount_num`, `amount_den` (bigint, `den > 0`, reduced, as
  `ledger_entries`), `currency`, `source_ref` (usage record id, billing reference or operator
  decision id), `level` (reconciled only), `occurred_at`. **Unique `(operation_id, kind,
source_ref)`.**
- Evidence on the cost axis (amends ADR-004a §2): `PENDING → METERED` requires a `metered` entry
  for the operation in the same transaction; `METERED → RECONCILED` requires a `reconciled`
  entry. The trigger checks both.
- Overage (spec §4.4): metered > cap (exact comparison) adds an `overage` entry for the exact
  difference, sets `model_operations.over_estimate` and blocks the budget
  (`blocked_reason = 'overage'`), all in the metering transaction. The metered entry carries the
  full amount; the overage entry is an annotation and is never added to spent again.
- **Spent** (ADR-004a §3) becomes exact: per operation of the period (month UTC of the entry's
  `occurred_at`), the reconciled amount if any, otherwise the metered amount, plus adjustments.
  The reserve step compares `spent + held + cap ≤ limit` as exact rationals. The upper bound of
  0019 (full cap of METERED/RECONCILED) is replaced with the write paths (0023).

### 2. Write paths (migration 0023, SECURITY DEFINER, EXECUTE granted to `levyrail_app`)

`start_call(operation)` (RESERVED → PENDING), `release_hold(operation, reason)`
(RESERVED → RELEASED), `record_provider_rejection(operation, http_status, error_class)`
(PENDING → RELEASED), `record_usage(operation, provider_request_id, usage…)` (usage record,
metered entry, overage, PENDING → METERED; a duplicate is a no-op), `record_reconciliation(…)`
(reconciled entry, METERED → RECONCILED) and `operator_settle_unknown(…)` (§3). Each takes the
budget then the reservation lock, writes its rows and its cost event in one transaction, and
derives the tenant from `app.org_id`, never from an argument. The app still has no INSERT on
`cost_events`, `usage_records` or `cost_entries`.

### 3. Operator decision on an unknown outcome

An operation whose outcome is unknown stays `PENDING` with its full hold (spec §4.3) until
reconciliation or an operator decision. `cost_events` gains `actor_kind` (`system` | `user`) and
`actor_user_id` (same-org reference). `operator_settle_unknown` requires a **user** actor of the
operation's org, a non-blank reason, and one of:

- `not_charged`: PENDING → RELEASED, reason `operator_not_charged`. If billing later shows a
  charge, it is recorded as an `adjustment` entry (allowed on a released operation) and counts
  in spent.
- `charged_at_cap`: a `metered` entry equal to the cap (`source_ref` = the decision id), then
  PENDING → METERED.

No system path can settle an unknown outcome; a refusal of the gateway (`refused`, #147) is never
a settlement.

### 4. Exact amounts on the receipt (amends ADR-004 §1, api-spec §4.2)

- A `known` amount keeps `amount_micros` as an **integer string**, the exact value **rounded up**
  to the micro-unit (display rounding, CLAUDE.md rule 1, upward so a receipt never understates a
  cost). When the exact value is fractional, the amount also carries
  `exact: { "num": "<integer>", "den": "<positive integer>" }` (reduced, strings).
- `total.amount_micros` / `total.known_micros` is the rounded-up **sum of the exact values**,
  never a sum of rounded lines; `exact` appears on the total under the same rule.
- Generation lines carry the four values of ADR-004 §1: `estimated` (`basis: server_cap`, the
  operation's cap, always known), `reserved` (the hold while it is RESERVED or PENDING;
  `not_applicable` once released or metered), `metered` (`pending` until METERED), `reconciled`
  (`pending` until RECONCILED; `level` from the billing source). `amount` keeps its meaning (best
  known: reconciled, else metered; `pending` while neither). Pending is never `"0"`.
- A `RELEASED` line (the hold was released, nothing was metered) is never `pending` (issue #283):
  `metered`, `reconciled` and `reserved` are `not_applicable`, and `amount` is `not_applicable`
  (reason `hold_released`), or `known` when a charge was billed after the release (§3; basis
  `provider_billing`, the sum of its adjustments). A `known` amount on an estimate basis is `"0"`
  there: a cap or an estimate never stands as money spent (the cost schema of
  `packages/contracts/src/api/cost.ts` holds both rules).
- `basis` gains `server_cap`. The receipt is read in one REPEATABLE READ snapshot
  (`withOrgSnapshot`).

### 5. The generation step (LEV-004c)

- **Route:** `POST /v1/workflows/{workflow_id}/generations` (agent key, scope `workflows:write`,
  `Idempotency-Key` required; the workflow must belong to the key's agent). Body: `brief`
  (string, §1.8 limits). Response `202`: `operation_id`, `cost_status` (`RESERVED`), `cap_micros`.
  Problems: `budget_exceeded` / `budget_blocked` (`409`), `generation_exists` (`409`, one per
  workflow), `not_found` (`404`), validation and idempotency as §1.
- **Transaction 1 (route):** the operation (cap from the pinned configuration, computed without
  any provider call), its reservation (the reserve step), and a `generate` job, in one
  transaction (rule 3). Over budget → nothing is written and **no provider request is made, not
  even a token count**.
- **Worker `generate` job:** transaction 2 records `start_call` (RESERVED → PENDING; an expired
  or blocked hold ends the job without a call). Then, with no transaction open, the gateway
  prepares and sends **once** (rule 5). Transaction 3 records the outcome:
  - succeeded → usage and metered entry (and overage), PENDING → METERED, and the generated
    `title` and `content` stored on `model_operations` (new nullable columns);
  - failed (documented rejection) → `record_provider_rejection`;
  - unknown → nothing changes: the hold stays PENDING; the request id, if any, is stored for
    read-only reconciliation. The job is done and never re-run.
- **Read:** `GET /v1/workflows/{workflow_id}/generation` returns `operation_id`, `cost_status`,
  and `title` / `content` once METERED.
- **Propose:** `POST /v1/actions` accepts the generated content as today (`title`, `content`); the
  receipt's generation line links the workflow's operation. Whether propose must reference the
  operation (and refuse content that differs) is left to LEV-005.

## Consequences

- Migrations 0022 (entries, usage, evidence, actor columns) and 0023 (write paths, exact spent),
  then the receipt change (contracts, OpenAPI, serializer), then LEV-004c (route, job kind
  `generate`, worker handler, end-to-end tests with a fake provider). Each PR under R2.
- `JOB_KINDS` gains `generate`; the worker gets a model gateway from configuration
  (`ANTHROPIC_API_KEY` from the environment only; CI uses the fake provider).
- api-spec §2 gains §2.7/§2.8 and §4.2 the `exact` and `server_cap` rules in the receipt PR.
