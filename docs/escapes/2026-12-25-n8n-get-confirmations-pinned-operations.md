# 2026-12-25: the pinned list of the n8n node's operations gains `getConfirmations`

Not an escape (no bug): a record under hard rule 9, because a merged test was edited (kind D of
docs/WORKING_AGREEMENT.md: a registration list gains a name the same PR creates).

- **What changed.** `integrations/n8n/test/node.test.ts` ("has exactly the ten operations", now
  "eleven"): the sorted list gains `"getConfirmations"`. Nothing was removed and no expectation was loosened: the
  checks that no operation decides or touches the kill switch, and that no field names a tenant, also
  run on the new operation and fields, and pass.
- **Where the new operation is tested.** `integrations/n8n/test/confirmations.test.ts`.
