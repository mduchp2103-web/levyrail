# ADR-004e — A zero estimate at a full budget

- Status: **Proposed** (C13, 29/12/2026). Needs maintainer approval (rule 8) before any code.
- Finding: R3-6 (should-fix): "a cost estimate of zero passes even when the budget is used up".
- Amends: ADR-004a §2 (the reserve step), ADR-007 §2.3 (the token) and §2.6 ("Hold"), and
  ADR-007 §5 (acceptance tests).
  Nothing else changes: the API contract, the receipt, the signed payloads, the meaning of
  `estimated`, `reserved`, `metered` and `reconciled` (rule 7), and every amount on every line.
- Code after approval: one migration by C1, which changes `check_reservation_start` and
  `start_call`, with its tests. C3 adds one detail value to the spec and
  OpenAPI text (§2.3). No new error code, no contract shape, no SDK and no web change.

## 1. Context

ADR-007 §2.6 lets a delegated proposal carry the estimate `"0"`, and holds exactly that amount. The
reserve step (`check_reservation_start`, last body in 0113) refuses a hold unless

```
spent + held + amount ≤ limit        (exact, in micro-units)
```

With `amount = 0`, the condition is `spent + held ≤ limit`. A budget whose spent and holds have
reached its limit **exactly** therefore still accepts any number of zero holds. Each of them gets
a token. Its later report is metered in full (ADR-007 §2.6 "Above the reservation"), and the first
report above its zero reservation blocks the budget. But every token issued before that block can
still report, and each report is metered too.

Reproduced on 26/12 (levyrail-ops #2, 8096291058): with a limit of 250 000 and spent of 250 000,
three zero-estimate actions, each reporting 900 000, end at spent 2 950 000. The budget's
promise, that no new action is held once the money is used up, does not hold for this one
estimate.

A non-zero estimate cannot do this. Each one needs room, so the number of such holds at a budget is
bounded by its room. Only a zero hold needs none.

`"0"` is a real estimate and must keep working. A delegated action that costs nothing, such as a
publish on the customer's own site, reports an empty cost list. A budget whose limit is 0 (the
signup and client functions accept 0) runs only such actions today.

## 2. Decision

1. **Full.** A budget is **full** when `spent + held ≥ limit`. This is read under the budget row
   lock, by the same `spent` and `held` as the reserve step today.
2. **At propose (the reserve step).**
   - The existing check stays first and unchanged: a hold is refused unless
     `spent + held + amount ≤ limit`. So a zero hold at a budget **over** its limit is refused, as
     today.
   - Then, if the budget is full, a hold of `0` is accepted **only if the budget has no other open
     zero hold**. If it has one, the new hold is refused with the existing `budget_exceeded` error
     (`409`, nothing written; ADR-007 §2.2).
3. **At the token (`start_call`).** A token for an action whose hold is `0`, at a full budget, is
   issued only if **no other zero hold of the budget is `PENDING`**, that is, holds a token whose
   outcome is not yet settled. Without this rule, zero holds admitted while the budget had room
   could all take tokens after it became full (§4, test 20).
   - **The answer:** `409 action_not_executable` with `detail: "budget_full"`. This follows the
     precedent of `wallet_limit_changed` (spec §4.2, §4.14), so the token's closed list of error
     codes, and every released SDK, stay unchanged.
   - **The work:** the migration raises `action_not_executable: budget_full`. The existing
     `asTokenError` (`packages/db/src/actions/execution-token.ts`) already splits that into the code
     and its detail, and the route passes the detail on, so no TypeScript change is needed. C3 adds
     the detail value to spec §4.2 and to the OpenAPI text of the `409`.
4. **Open.** An open zero hold is a reservation of this budget with `amount_micros = 0` that `held`
   counts: `RESERVED` before its expiry, or `PENDING`. This is the same filter as `held`, so one
   rule decides both.
5. **A budget with room is unchanged.** When `spent + held < limit`, every hold and token that
   passes today passes, zero included and in any number.
6. **Non-zero holds and their tokens are unchanged.**
7. **No race.**
   - The reserve step already locks the budget row `FOR UPDATE` before it reads `spent` and
     `held`. `start_call` already locks the same row `FOR UPDATE OF bu` (0051), before the new
     read. So two
     zero holds, or two zero tokens, at a full budget take turns, and at most one passes.
   - A REPEATABLE READ caller gets a serialization error in the reserve step, through its no-op
     `UPDATE` of the budget row (0113). `start_call` (0051) has no such update. The migration adds
     the same no-op update there, so a caller with a stale snapshot gets a serialization error
     instead of missing a `PENDING` zero hold.
8. **What it bounds.** While the budget is full, no token is issued for a zero-hold action while
   another zero hold is `PENDING`.
   - Its report, if it meters anything above 0, blocks the budget (ADR-007 §2.6), and the block
     refuses every later hold and token.
   - A report of `unknown`, or of items held by another operation (ADR-007 §2.6, amendment of
     27/12), meters nothing and blocks nothing. The hold stays `PENDING` and keeps the place.
   - Tokens issued **before** the budget became full are §3's risk, not bounded here.
9. **Undo.** A delegated undo takes a zero hold (`packages/db/src/actions/undo-delegated.ts`).
   - At a full budget, an undo is therefore refused while another zero hold of the budget is open,
     including a free action that still waits for approval. A zero-limit budget runs one free
     action or undo at a time.
   - The refusal is the budget's `409`. The owner frees the place by rejecting or cancelling the
     open action (an approval keeps its hold), or by asking the operator to raise the limit.
   - Exempting undo is rejected (§5): an undo's report is self-reported like any other.
10. **What the customer sees.** While one zero hold is open, another zero proposal at a full budget
    gets `409 budget_exceeded`, as a proposal that does not fit. While one is `PENDING`, a token for
    another gets `409 action_not_executable` with `detail: "budget_full"`.
    - A zero-estimate action stuck in `PENDING` (no report, R5-1; its cost is still pending) holds the place until the operator settles
      it (ADR-004b §3, `operator_settle_unknown`). There is no customer route today. An owner route
      is ADR-004d's question (draft #2750); the limit itself is changed by the operator.
    - The spec's text for `budget_exceeded` (C3) gains one line when the code lands.

## 3. Stated limit

- **A budget with room.** While `spent + held < limit`, zero holds and their tokens remain
  unbounded in number, as any under-estimate is. An agent may take many zero tokens while one
  micro-unit of room remains, and each may report a large cost before the first overage blocks.
  This is the general risk of a self-reported estimate (ADR-007 §2.6). This ADR closes only the
  full budget, where a hold proves nothing at all.
- **Why not more.** A bound on open zero holds at every budget would refuse legitimate parallel
  free actions. If the maintainer wants one, it is a separate line, with a number the maintainer
  chooses.
- **The month.** `spent` is per UTC month (ADR-004c), and on the first of the month it starts again
  at 0. `held` has no month (0113). A budget that was full only because of last month's spent is
  then full no more, so last month's open zero hold no longer limits the new month, and its report
  counts in the month it is made. A budget that open holds still fill, or whose limit is 0, stays
  full.

## 4. Acceptance tests (added to ADR-007 §5)

Real PostgreSQL, two orgs with a budget each, two agents per org:

17. **The race at a full budget.**
    - Setup: org A's budget has limit 250 000 and spent 250 000, with no open hold.
    - Two concurrent zero proposals: exactly one hold, and the other gets `409 budget_exceeded`
      with nothing written.
    - A third zero proposal, made sequentially: `409`.
    - Org B's budget, full in the same way, accepts its own first zero hold. The count is per budget.
18. **Over the limit.** The operator lowers the limit to 249 999 below a spent of 250 000, so the
    budget is over its limit and not blocked. A zero proposal is then refused by the existing check,
    as today. (An overage report would block the budget first and test another check.)
19. **The place frees.**
    - The hold of test 17 is released (denied, cancelled, or expired while `RESERVED`): the next zero
      proposal is accepted.
    - If it reports an empty list, it is metered at 0 (`PENDING → METERED`), no longer open, and the
      next zero proposal is accepted.
    - While it is still `PENDING` (no report, or `unknown`), the next zero proposal is refused.
20. **Tokens taken late.**
    - Limit 250 000, spent 249 999: three zero holds are admitted while there is room. Then a hold of
      1 fills the budget.
    - The first zero hold takes a token. The second and third token requests get HTTP `409`
      `action_not_executable` with `detail: "budget_full"`, and no token row is written.
    - The first reports 900 000: metered in full, an overage entry, the budget blocked. Spent ends at
      1 149 999 (at most 1 150 000 once the hold of 1 is metered): one report past the limit, never
      more.
21. **A budget with room is unchanged.**
    - Limit 250 000, spent 0: three concurrent zero proposals and their tokens all pass.
    - A zero-limit budget with nothing held accepts one zero hold, then refuses a second while the
      first is open.
22. **Undo.** At a full budget with one open zero hold, a delegated undo's proposal gets `409`.
    Once that hold is metered at 0, the undo is accepted.
23. **Red first.** The second proposal of test 17, and the second token of test 20, pass against
    today's `check_reservation_start` (0113) and `start_call` (0051), and are refused after the
    change.

## 5. Rejected

- **Refuse every zero hold at a full budget.** It stops a zero-limit budget from running any free
  action, which changes the meaning of a limit of 0 for budgets that exist today.
- **Hold a minimum amount for a zero estimate.** Then `reserved` would differ from `estimated`, and
  a free action would be refused at a budget with less room than the minimum. It changes rule 7's
  values on the receipt.
- **Exempt undo.** Its report is self-reported like any other, so an exempt undo would reopen the
  hole.
- **Count open zero holds across all budgets of the org.** A budget is its own limit; one client's budget must not stop another's (rule 2).

## 6. Effect on the hard rules

- **Rule 1:** the comparison stays exact; integer micro-units; no rounding.
- **Rule 2:** the count is per budget, under the same RLS and lock; the two-org test is test 17.
- **Rule 3:** a refused hold writes nothing, as today.
- **Rule 7:** no value changes meaning; pending stays pending, never 0.
