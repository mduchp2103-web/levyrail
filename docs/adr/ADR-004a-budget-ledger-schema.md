# ADR-004a — Budget, reservation and usage ledger: schema details

- Status: **Accepted** (Brief 30-A A5; amends ADR-004 and ADR-001 §4/§9 where they were silent)
- Date: 2026-11-25
- Ticket: LEV-004b · F-IDs: F03
- Builds on: ADR-001 §3, §4, §9; ADR-004; `docs/lev-004/spec.md` §3–§5

## Context

ADR-001 §4 sketches `budgets`, `model_operations`, `cost_reservations`, `usage_records` and
`cost_entries`; ADR-004 adds `price_versions` with one input and one output price. Four points
were left open and must be fixed before migration `0016`:

1. The founder's price table (`claude-haiku-5-5`) has **two tiers** by prompt length, the tier's
   price applying to the whole request. One input/output column pair cannot hold that.
2. ADR-001 §4 says `cost_reservations.status` changes "only together with an event row", but
   `action_events` belongs to an action, and a generation happens before the action exists.
3. Spec §3 counts "spent = sum of `cost_entries` of the period". With a `metered` entry, a later
   `reconciled` entry and an `overage` entry for the same operation, a plain sum counts one
   call two or three times.
4. Spec §4.4 blocks a budget after an overage "until an operator clears it": no column says so.

## Decision

1. **Price tiers.** `price_versions` (ADR-004 columns minus the two price columns) plus
   `price_tiers` (`price_version_id`, `max_prompt_tokens` nullable = unbounded,
   `input_micros_per_mtok`, `output_micros_per_mtok`, all `bigint`). Exactly one unbounded tier
   per version. Both tables are reference data without RLS, readable by `levyrail_app`, written
   only by migrations or the operator role, append-only. The first version
   (`anthropic/claude-haiku-5-5/2026-11-25`, source and date from `docs/lev-004/spec.md` §1.1) is
   inserted by migration `0016`.
2. **Cost events.** A new append-only `cost_events` table (`operation_id`, `seq`,
   `from_status`, `to_status`, `reason`, `data`, `occurred_at`), tenant-scoped like every other
   table. As with `action_events` (0013), inserting an event is the **only** way to change
   `cost_reservations.status` and `model_operations.cost_status`. A trigger takes the row lock,
   checks the transition and the current value, and updates both columns. Allowed:
   `RESERVED → PENDING | RELEASED`, `PENDING → METERED | RELEASED`, `METERED → RECONCILED`.
   Conditions, checked in the trigger under the budget (shared) and reservation (update) locks:
   `RESERVED → PENDING` only before `expires_at` and while the budget is not blocked;
   `RESERVED → RELEASED` only with a reason (deny, reject, cancel, expiry…);
   `PENDING → RELEASED` only with reason `provider_rejected` and the rejection recorded in `data`
   (`http_status` of a documented pre-processing rejection — 400, 401, 403, 404, 413, 429 — and
   `error_class`); `PENDING → METERED` and `METERED → RECONCILED` also require their ledger
   entries once `cost_entries` exists (0018). `released_at` is the transaction time, set once.
   The runtime role has **no INSERT on `cost_events`** and no UPDATE/DELETE on the cost rows: the
   axis moves only through the guarded SECURITY DEFINER functions of LEV-004b-2/-3, and a guard
   trigger refuses any other change, even by the owner role. A reservation holds exactly its
   operation's cap, and an operation never exists without its reservation (checked at commit).
3. **Spent.** For a budget and a period (calendar month, UTC, of the entry's `occurred_at`):
   per operation, the `reconciled` amount if one exists, otherwise the `metered` amount, plus
   any `adjustment` entries. `overage` entries are annotations of the metered amount ("over
   estimate") and are **not** added again. `held` follows spec §3 unchanged.
4. **Overage block.** `budgets.blocked_at` and `blocked_reason` (nullable). Recording an
   overage sets them in the same transaction. A blocked budget refuses every new reservation
   (`budget_blocked`). Only the operator role clears them (a later operator route); the app role
   cannot update budget limits or clear a block.
5. **Split of LEV-004b** (each PR under ~400 lines without generated snapshots):
   b-1 migration `0016` (all tables above, RLS, same-org triggers, the cost-event trigger,
   append-only rules, the seed price version); b-2 reserve and release (`FOR UPDATE`, expiry,
   concurrency on real PostgreSQL); b-3 usage, metering, overage and reconciliation; b-4 the
   receipt's four values (ADR-004 §1). Wiring into content generation comes after.

## Consequences

- `model_operations.price_version_id` references `price_versions.id` (text, e.g.
  `anthropic/claude-haiku-5-5/2026-11-25`, the same id as `HAIKU_5_5_V1` in
  `packages/model-gateway`).
- A price change is a new `price_versions` row with its tiers. Existing operations keep the
  version they were capped with.
- Tests: every new tenant table gets the two-tenant RLS test and a cross-org reference test;
  `cost_events` gets transition, "release exactly once" and append-only tests.
