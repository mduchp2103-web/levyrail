# 2026-12-08: merged tests C1 edited in the 0071 and 0072 pull requests

A record under hard rule 9, because merged tests were edited. One of the four is also an escape.

- **`#845` item 1, migration 0071 (ADR-009 §2.6 as amended; PR #894, approved one by one by C4).**
  A `succeeded` report of an `x402.payment` without its x402 block is now refused.
  - `packages/db/test/wallet-limits.pg.test.ts` (own commit `25f75d1a`): the succeeded payments
    send the block they must now carry. The expected states are unchanged.
  - `packages/db/test/x402-receipt.pg.test.ts`: "no block → spent at the approved amount" became
    "refused, then a person resolves UNKNOWN → spent at the approved amount".
  - `packages/db/test/x402-report.pg.test.ts`: "stored, counted at the approved amount" became
    "refused, nothing stored, hold HELD"; a new case covers both tenants, a retry with the block
    and a late report.
- **ADR-011 slice 2, migration 0072.** `packages/db/test/magic-links.pg.test.ts`: the list of
  functions `levyrail_auth` may call goes from three to five, with the eight-argument sign-in
  (ADR-011 §2.4). `packages/db/test/erase-account.pg.test.ts`: `HANDLED` gains `oauth_flows`
  (ADR-011 §2.9), each fixture account gains an identity, an identity-carrying token and a flow,
  and the counts follow the fixture. No other expectation was loosened.
- **Escape: an unhandled rejection in `erase-account.pg.test.ts`** (main `2edfb00a`, `tests (db)`
  red with 754 of 754 passing; #278, 7501019377). In "an unlock under way decides before the
  erasure reads the lock", the refused `erase_account` was awaited only after the await of the
  commit that lets it run. When the refusal arrived first, nobody was listening yet.
  - Root cause: a promise that is expected to reject was created and then left without a handler
    across another `await`.
  - Fix (own commit): the assertion on the rejection is started before the wait and awaited after
    the commit. Same assertion, same error; `erase_account` is unchanged.
  - Lesson: a promise expected to reject gets its handler in the statement that creates it.
