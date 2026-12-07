# 2026-12-07: one type cast removed from apps/web/test/receipt.test.tsx

Not an escape (no bug): a record under hard rule 9, because a merged test was edited.

- **What changed.** `apps/web/test/receipt.test.tsx`, one line (the row "a passing result that carries
  no evidence"): `{ ...readback("e1", "pass"), evidence: null } as unknown as Results[number]` became
  `{ ...readback("e1", "pass"), evidence: null }`. The value, the case name and the expectation
  are the same.
- **Why.** `VerificationResult.evidence` now allows `null` (the receipt of an erased action, ADR-010 §2.5),
  so the cast that forced `null` into the old type is "unnecessary" to ESLint
  (`no-unnecessary-type-assertion`) and `pnpm lint` fails on it.
- Own commit, the named line only, as the working agreement asks. The row still expects the page to
  read VERIFIED with a null evidence and no erased time as UNKNOWN.
