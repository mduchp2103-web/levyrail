# 2026-12-07: the fixture of api-report-preview.test.ts gains the F3 cost-source fields

Not an escape (no bug): a record under hard rule 9, because a merged test was edited.

- **What changed.** `tests/contract/api-report-preview.test.ts`: the sample report gains
  `self_reported_micros` and `measured_micros` in its `cost` line, `self_reported_micros` in its row's
  cost and an empty `x402_payments`; the `withCost` helper of the case "a pending cost has no
  amount" fills `self_reported_micros` (`null` with no amount, `"0"` with one) before the cost under
  test. Every expectation is unchanged and none was loosened: each refused cost is still refused by
  the rule it was written for (a figure exactly for `metered`/`reconciled`).
- **Why.** Founder 7/12 (#278 7485017170 item 6): the monthly report shows where a cost comes from.
  The contract `MonthlyReport` (route still `planned`) gains required fields, so a sample without
  them no longer parses.
- **Where the new fields are tested.** `tests/contract/api-report-sources.test.ts` (contract),
  `packages/db/test/monthly-report-sources.pg.test.ts` (the read, two tenants) and
  `apps/api/test/report.pg.test.ts` (the route).
- Own commit, named lines only, as the working agreement asks.
