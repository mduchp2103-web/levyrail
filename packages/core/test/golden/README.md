# Golden cases

Each case is run through `determineLiability` and `determineTax` with the **real** RulePack of
`knowledge/rulepacks/<JUR>/` (`test/golden.test.ts`).

- `<jur>/_base.yaml`: the engine input every case starts from. A case's `input` is merged over it
  (objects merged key by key, lists replaced). `amount_atomic` is written as a string.
- `expected`: the result **worked out by hand from the law** (article in a pinned snapshot, or the
  Commission's Explanatory Notes), never copied from the engine. Amounts are exact decimals or
  fractions (`"10000/123"`), in currency units.
- `basis`: where the law says it (source id from `knowledge/sources`, location).
- `engine_gap` (optional): the law gives `expected`, but the engine cannot reach it yet because a
  RulePack value or engine rule is missing. The test then checks that the engine stops with exactly
  this status and reason (never a wrong number) and the `question` says what must be decided. When
  the gap is closed, delete `engine_gap` and the test checks `expected`.
- Exchange rates and valuation rates in `input` are test inputs, not published rates.
