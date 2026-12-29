# ADR-004e — A zero estimate at a full budget

- Status: **Proposed** (C13, 29/12/2026). Needs maintainer approval (rule 8) before any code.
- Finding: R3-6 (should-fix): "a cost estimate of zero passes even when the budget is used up".
- Amends: ADR-004a §2 (the reserve step) and ADR-007 §2.6 ("Hold") and §5 (acceptance tests).
  Nothing else changes: the API contract, the receipt, the signed payloads, the meaning of
  `estimated`, `reserved`, `metered` and `reconciled` (rule 7), and every amount on every line.
- Code after approval: one migration by C1, which changes `check_reservation_start` only, with its
  test. No route, contract, SDK or web change.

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

1. **The rule.** A budget is **full** when `spent + held ≥ limit`. This is read in the reserve step,
   under its budget row lock, by the same `spent` and `held` as today. At a full budget, a hold of
   `0` is accepted **only if the budget has no other open zero hold**. If it has one, the new hold is
   refused with the existing `budget_exceeded` error (`409`, nothing written; ADR-007 §2.2).
2. **What counts as "open".** An open zero hold is a reservation of this budget with
   `amount_micros = 0` that `held` counts: `RESERVED` before its expiry, or `PENDING`. That is the
   same filter as `held`, so one rule decides both.
3. **A budget with room is unchanged.** When `spent + held < limit`, every hold that fits passes,
   zero included and in any number, as today.
4. **Non-zero holds are unchanged.**
5. **No race.** The reserve step already holds the budget row `FOR UPDATE` before it reads
   `spent` and `held`, so two zero holds at a full budget take turns and at most one passes. The new
   count runs after that lock, with no new lock and no new lock order.
6. **What it bounds.** At a full budget, at most one action whose cost was not held is in flight.
   Its report, if above 0, blocks the budget (ADR-007 §2.6), and the block refuses every later hold
   and token. The loss past the limit is therefore at most **one** report. A zero-limit budget
   keeps running free actions, one at a time.
7. **What the customer sees.** The second zero proposal at a full budget gets the same `409` as a
   proposal that does not fit. A free action stuck in `PENDING` (no report, R5-1) holds this one
   place until it is settled. The budget is full in that case, so the owner raises the limit or
   settles the action (ADR-004b §3). This line goes into the spec's text for `budget_exceeded`
   (C3) when the code lands.

## 3. Stated limit

With room left (`spent + held < limit`), zero holds remain unbounded in number, and so does any
under-estimate. An agent may propose many free actions at once while one micro-unit of room
remains, and each may report a large cost before the first overage blocks. This is the general
risk of a self-reported estimate (ADR-007 §2.6). This ADR closes only the full budget, where the
hold proves nothing at all. A bound on open zero holds at every budget would refuse legitimate
parallel free actions. If the maintainer wants it, it is a separate line, with a number chosen by
the maintainer.

## 4. Acceptance tests (added to ADR-007 §5)

Real PostgreSQL, two orgs with a budget each, two agents per org:

17. **Full budget, two zero proposals.**
    - Setup: org A's budget has limit 250 000 and spent 250 000. Agent 1 proposes with estimate
      `"0"`.
    - Agent 1's proposal gets a hold.
    - Agent 2's zero proposal, sequential and also concurrent: `409 budget_exceeded`, nothing
      written.
    - Org B's budget, full in the same way, accepts its own first zero hold. The count is per budget.
18. **The place frees once the first hold leaves.**
    - The hold of test 17 is released (denied, or reported with an empty list): the next zero
      proposal at the full budget is accepted.
    - If that hold is still `PENDING`, the next zero proposal is refused.
19. **The first report above 0 blocks the budget.** The hold of test 17 reports 900 000: metered in
    full, an overage entry, the budget blocked. The next zero proposal is refused as blocked. Spent
    ends at 1 150 000, never above one report past the limit.
20. **A budget with room is unchanged.**
    - Limit 250 000, spent 249 999: three concurrent zero proposals all get a hold.
    - A zero-limit budget with nothing held accepts one zero hold, then refuses a second while the
      first is open.
21. **Red first.** Test 17's second proposal is accepted against today's `check_reservation_start`
    (0113), and refused after the change.

## 5. Rejected

- **Refuse every zero hold at a full budget.** It stops a zero-limit budget from running any free
  action, which changes the meaning of a limit of 0 for budgets that exist today.
- **Hold a minimum amount for a zero estimate.** Then `reserved` would differ from `estimated`, and
  a free action would be refused at a budget with less room than the minimum. It changes rule 7's
  values on the receipt.
- **Refuse when the budget is full and a zero hold is open, counting holds of other budgets of the
  org.** A budget is its own limit; one client's budget must not stop another's (rule 2).

## 6. Effect on the hard rules

- **Rule 1:** the comparison stays exact; integer micro-units; no rounding.
- **Rule 2:** the count is per budget, under the same RLS and lock; the two-org test is test 17.
- **Rule 3:** a refused hold writes nothing, as today.
- **Rule 7:** no value changes meaning; pending stays pending, never 0.
