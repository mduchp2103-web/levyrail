# ADR-004a — Budget, reservation and usage ledger: schema details

- Status: **Accepted** (Brief 30-A A5; amends ADR-004 and ADR-001 §4/§9 where they were silent; §6 founder decision 26/11/2026)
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
   inserted by migration `0016`. A version is **sealed at commit**: tiers can be added only in
   the top-level transaction that created it (savepoints allowed), checked against
   `price_versions.created_xact`, which the database stamps with `pg_current_xact_id()`; at
   commit a version has exactly one unbounded tier and prices that never fall as the bound
   grows. `recorded_at` and `created_xact` are always set by the database.
2. **Cost events.** A new append-only `cost_events` table (`operation_id`, `seq`,
   `from_status`, `to_status`, `reason`, `data`, `occurred_at`), tenant-scoped like every other
   table. As with `action_events` (0013), inserting an event is the **only** way to change
   `cost_reservations.status` and `model_operations.cost_status`. A trigger takes the row lock,
   checks the transition and the current value, and updates both columns. Allowed:
   `RESERVED → PENDING | RELEASED`, `PENDING → METERED | RELEASED`, `METERED → RECONCILED`.
   Conditions, checked in the trigger under the budget (shared) and reservation (update) locks:
   `RESERVED → PENDING` only before `expires_at` and while the budget is not blocked; `RESERVED →
RELEASED` only with a reason (deny, reject, cancel, expiry…); `PENDING → RELEASED` only with
   reason `provider_rejected` and the rejection recorded in `data` (`http_status` of a documented
   pre-processing rejection — 400, 401, 403, 404, 413, 429 — and `error_class`); `PENDING → METERED`
   and `METERED → RECONCILED` also require their ledger entries once `cost_entries` exists.
   `released_at` is the transaction time, set once (release exactly once). The runtime role has **no
   INSERT on `cost_events`** and no UPDATE/DELETE on the cost rows: the axis moves only through the
   guarded SECURITY DEFINER functions of LEV-004b-2/-3, and a guard trigger refuses any other
   change, even an UPDATE by the owner role: a status column changes only from inside the cost-event
   trigger (`pg_trigger_depth() > 1`), for that event's operation and to its status. (Altering
   triggers is DDL, done only by migrations.) Expiry is checked on the wall clock
   (`clock_timestamp()`), after the locks; the budget row is locked `FOR UPDATE` on both the reserve
   and the event path. A reservation holds exactly its operation's cap, and an operation never
   exists without its reservation (checked at commit).
   **Reserve in the database (LEV-004b-1b, independent review of 0018).** The insert of a
   reservation _is_ the reserve step of spec §3, enforced by its trigger whoever inserts it:
   it locks the budget row (`FOR UPDATE`), refuses a blocked budget (`budget_blocked`) and
   admits the cap only if `spent + held + cap ≤ limit_micros` (`budget_exceeded`). Until
   `cost_entries` exists, `spent` is the full cap of the month's `METERED`/`RECONCILED`
   reservations, an upper bound. Both rows are stamped `created_at = now()`; a reservation must
   expire after `now()`. An operation's price version must be the current one for its model,
   and its cap must cover its token limits at that version's tier prices (`≥`, never `=`, so a
   larger documented bound such as §6 stays valid); `max_input_tokens > 0`.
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

6. **Reservation bound (founder decision, 26/11/2026).** The provider documents its token
   count as an estimate, so it cannot bound a call's cost. The reservation uses the only
   documented bound: the model's **context window** (the API refuses larger input with a 400
   before any processing), priced at that length's tier, plus `max_tokens` at that tier's output
   price (`docs/lev-004/spec.md` §2). For `claude-haiku-5-5` (1 000 000-token window, > 100K
   tier: USD 0.50 / 2.50 per MTok) and `max_tokens` 4 000: **510 000 micro-USD (USD 0.51) held
   per call**.
   - A hold is not spend: once usage is recorded the reservation is released down to the
     metered cost (typically a fraction of a cent). Real cost is unchanged.
   - The demo budget **stays at USD 10/month** (`limit_micros = 10 000 000`): at most
     **19 calls can be held at once** (19 × 510 000 = 9 690 000 ≤ 10 000 000; a 20th is refused
     with `budget_exceeded` until a hold is released or metered).
   - A call whose outcome is **unknown keeps its full hold** (`PENDING`) until reconciliation or
     an operator decision (spec §4.3); it is never released by guess.
   - **Note for LEV-008 (per-customer quotas).** Small free per-customer quotas cannot carry a
     USD 0.51 hold per call. Before beta they need a tighter, **documented** bound — for example
     an enforced prompt size limit that the provider guarantees, or another provider-documented
     ceiling — decided in a new ADR. Until then the context-window bound applies everywhere.

7. **Metered cost is exact (Codex review of #131).** Hard rule 1 allows rounding only for a cost
   cap and for display. The metered cost of a call — usage × the operation's price version — is
   therefore an **exact rational number of micro-units** (e.g. one input token at USD 0.10/MTok =
   1/10 micro-USD), never rounded; the cap stays rounded up. Rule 1's "bigint micro-units" holds
   as a bigint numerator and denominator (`packages/money` `Rational`). Consequences that the
   rest of LEV-004b must follow — this item **amends ADR-001 §4** where it says
   `cost_entries.amount_micros`:
   - `cost_entries` stores `metered`, `reconciled`, `adjustment` and `overage` amounts exactly,
     as numerator and denominator (like `ledger_entries`), not as an integer;
   - budget arithmetic (`spent + held + cap ≤ limit`, spec §3) and the overage test
     (`metered > cap`, §4.4) compare exact rationals; the overage entry is the exact difference;
   - a reservation's `amount_micros` stays the integer cap; it is never set to a fractional
     metered value ("released down to metered" is a status change plus the metered ledger
     entry, not an update of the amount);
   - the receipt's representation of a fractional amount (api-spec §4.2 requires integer
     strings today; whether to round per line, how the total is formed, whether num/den is
     carried) is decided in a **new ADR before LEV-004b-4 code**; until then no fractional value
     reaches a receipt.

## Consequences

- `model_operations.price_version_id` references `price_versions.id` (text, e.g.
  `anthropic/claude-haiku-5-5/2026-11-25`, the same id as `HAIKU_5_5_V1` in
  `packages/model-gateway`).
- A price change is a new `price_versions` row with its tiers. Existing operations keep the
  version they were capped with.
- Tests: every new tenant table gets the two-tenant RLS test and a cross-org reference test;
  `cost_events` gets transition, "release exactly once" and append-only tests.
