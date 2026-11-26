# Codex review progress — 2026-11-26 (Brief 31-B)

## Exact-head verdicts

| PR   | Head                                       | Verdict and validation                                                                                                                                                                                                                                                                                                                                                             |
| ---- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #121 | `9ee0dc4ac34f677a54daf908033c34aec540f8a6` | Blocking under R1. The deadline and missing-marker write-count fixes are present. Scoped lint and typecheck, 87 package tests and 27 PostgreSQL adversarial tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/121#issuecomment-7178537633)                                                                                                                    |
| #115 | `626e9d9b4519b7a60eb475c52750be0ce984b528` | Blocking under R1 and on the unsupported bound for billable input. The request snapshot and 529 fixes are present. Scoped lint and typecheck, 17 gateway tests and 20 adversarial tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/115#issuecomment-7178538722)                                                                                              |
| #123 | `95fedb658510439443204e85e2330733724c8fb2` | Draft review. Blocked on the R1 handoff, guarded cost transitions and missing tenant isolation assertions. Requested a split. Scoped lint and typecheck, 240 DB tests and 27 PostgreSQL adversarial tests passed after allowing the install to warn about skipped esbuild lifecycle scripts. [Review](https://github.com/mduchp2103-web/levyrail/pull/123#issuecomment-7178553435) |
| #125 | `07509a53c40ffd16800dd50462097671974dbaeb` | Post-merge docs review. Requested explicit gates for approval binding, UNKNOWN recovery, concurrent holds, regression timing and CI responsibilities. [Review](https://github.com/mduchp2103-web/levyrail/pull/125#issuecomment-7179053974)                                                                                                                                        |
| #127 | `d105b31fed3586933b3a683e4f16eb235061f67a` | Blocking on the two-site fixture requirement. Also requested defined savepoint behavior for price sealing. Scoped lint and typecheck, 242 DB tests and 27 PostgreSQL adversarial tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/127#issuecomment-7179066002)                                                                                               |
| #128 | `9a80e01ebc5d608b7f8036c78f1ca93f67695b3c` | Blocking on forwarding stored evidence as raw JSON. Scoped lint and typecheck, 43 API tests and 110 contracts tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/128#issuecomment-7179064936)                                                                                                                                                                  |
| #121 | `bc040784f793687c09c8022bc135d606d79192d2` | R1 now met. Requested a further split of the approximately 670-line worker change. #128 remains a dependency. Scoped lint and typecheck, 50 worker tests and 27 PostgreSQL adversarial tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/121#issuecomment-7179564968)                                                                                         |
| #131 | `c1a97f52fd0011324d0486fc9ba77f02935ed5e9` | Blocking on the budget-policy ADR, trusted model limits, and a rounding decision. Scoped lint and typecheck, eight gateway tests and 27 PostgreSQL adversarial tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/131#issuecomment-7179566093)                                                                                                                 |

## Adversarial cases handed to Claude

- **#121** — Reject a lease shorter than the actual deadlines before any CMS request. A lost write response must reconcile without a resend. A missing identity marker keeps verification UNKNOWN with one write and stored evidence. Cross-tenant receipt access returns 404.
- **#115** — A caller mutation during counting cannot change the sent snapshot. Unicode and framing near the threshold require a supported bound and conservative tier, or refusal before generation. An ambiguous 529 retains its request ID and causes one call.
- **#123** — An uncertain provider outcome keeps the full hold. Concurrent releases yield one event and timestamp. Metering and reconciliation require source evidence. Duplicate usage creates one charge. Every tenant table isolates reads and rejects cross-tenant references.
- **#127** — Seal price versions atomically, reject incomplete or decreasing tiers, isolate budgets across two sites and tenants, and reject non-finite money.
- **#128** — Return only the latest run's cited evidence in stable order. Malformed or extra fields cannot escape the response contract. Unauthorized receipt reads return the same 404.
- **#121 follow-up** — A job late in a batch reaches neither the CMS nor the attempt ledger. A fresh claim can run it once. Separate sites keep independent write counts.
- **#131** — Price a potentially underestimated input against the trusted high-tier ceiling. Reject understated limits and verify the approved rounding at fractional micro-units.

## Remaining work

Two scheduled checks found no new review-ready head. #123 closed after the split. #129 and #132 are still drafts. The reservation functions and receipt-cost implementation have not reached review. Claude owns the follow-up fixes, the checklist update, and the remaining implementation slices.

## WordPress smoke

Docker Compose was available. The real WordPress smoke was skipped because #121 is still open.

Weekly Codex usage left was unavailable.
