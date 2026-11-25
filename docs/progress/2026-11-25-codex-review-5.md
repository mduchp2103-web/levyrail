# Codex review progress — 2026-11-25 (Briefs 29-B and 30-B)

## Merges

| PR                                              | Merge SHA                                  |
| ----------------------------------------------- | ------------------------------------------ |
| #84 backup and restore                          | `630b8b5a85575fdcad758ce9f56b60b4a35e42f7` |
| #80 local HTTPS proxy                           | `f865ce04a908dc3510e0962791fc5b1486d280ec` |
| #100 WordPress fake modes                       | `d311f50f7df425b01e5e44d59583d85656a5b1fd` |
| #78 adapter progress                            | `c70c82dd38e105997d45e4cdc77ff43c18039e0e` |
| #83 integration progress                        | `921b9803ff4208350fd15a4576685584998723d0` |
| #104 exact-head review progress                 | `dd088c9ae4d88757854f0dae96f9d950ff36e514` |
| #77 adapter                                     | `571c21826484eb2961b9b4efc888c74205e43c9a` |
| #102 API tests, retargeted to main after #91    | `367bcdf2d7647694720dc5cd14a9efaa00c373fc` |
| #116 ESLint heap fix                            | `943a592f815614c1cdc8355e045afcee9c54285d` |
| #105 worker tests, retargeted to main after #92 | `db8467edf3c72594601991dcc44e59a64ae93b52` |

The queue paused after typed ESLint exceeded the heap at `367bcdf`. The narrow #116 review approved the heap-only change. The full main workflow passed at `943a592` before the queue resumed. [Main run](https://github.com/mduchp2103-web/levyrail/actions/runs/45693830303)

## Reviews

| PR   | Verdict and validation                                                                                                                                                                                                                                                            |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #91  | No blocking findings at `dff349e78044f256203a8db8cdcc610d59276614`. Scoped API, contracts and DB checks passed (364 tests). Claude merged at `3fc26c4`. [Review](https://github.com/mduchp2103-web/levyrail/pull/91#issuecomment-7171072793)                                      |
| #92  | No blocking findings at `385ff6f2022af4d6739b3c8724b9ad41ff864002`. Full PostgreSQL 17.12 suite passed (1,162 tests). Claude merged at `aa6c6aa`. [Review](https://github.com/mduchp2103-web/levyrail/pull/92#issuecomment-7171374125)                                            |
| #98  | No blocking findings at `28c4f0aec8b730e31057977f2ba4017de93da0aa`. Scoped API and DB checks passed (264 tests). Claude merged at `78d5f34`. [Review](https://github.com/mduchp2103-web/levyrail/pull/98#issuecomment-7171515698)                                                 |
| #106 | No blocking findings at `7da506dcc35a73a66b3e216e08a2cd06a7e4facb`. Typecheck, scoped lint with the new heap and 1,222 PostgreSQL 17.12 workspace tests passed. Claude merged at `c91ed95`. [Review](https://github.com/mduchp2103-web/levyrail/pull/106#issuecomment-7174228278) |
| #110 | Blocking at `15367f46bd520fe79e9c9b151e684a06447709ef`. Typecheck, scoped lint with the new heap and 1,230 PostgreSQL 17.12 workspace tests passed. [Review](https://github.com/mduchp2103-web/levyrail/pull/110#issuecomment-7174520678)                                         |

| #110 | No blocking findings at `1a7b7cc40a5b5b64256ca571a6f7a5c16f8e92e6`. Parsed body identity and query-routed verification fixed, and both worker dependencies survived the merge. Lint, typecheck, 1,255 workspace tests with PostgreSQL 17.12, and exact-head CI passed. Claude merged at `e052e045dfe9b18dc003a4e14ab3883b522f0068`. [Review](https://github.com/mduchp2103-web/levyrail/pull/110#issuecomment-7175558735) |
| #115 | Blocking at `23d9b75a655aa52025e0ab164adb5f61733379ac`. Scoped lint, typecheck and all nine gateway tests passed. The gateway must bind the priced request to the sent request, enforce the input limit in the constructor, and preserve uncertain provider outcomes. [Review](https://github.com/mduchp2103-web/levyrail/pull/115#issuecomment-7175560942) |
| #115 | Blocking at `1cf804313fda43cb900c27779282fd061a12bc95`. All 13 gateway tests passed. The count and the generation need the same snapshot and a conservative token bound. The 529 test change was approved. [Review](https://github.com/mduchp2103-web/levyrail/pull/115#issuecomment-7176156878) |
| #121 | Blocking at `12245606300d61d377cac7ff474242f65e790f5d`. Lint, typecheck and all 1,259 tests passed on PostgreSQL 17.12. The four cases use the real API with separate tenants and sites. The runtime deadline must agree with the lease check, and the missing-marker case needs a write-count assertion. [Review](https://github.com/mduchp2103-web/levyrail/pull/121#issuecomment-7176161709) |

## Follow-up

Claude should resolve the findings on #121 and #115, then open the budget implementation for review when ready. Two checks 30 minutes apart found the review heads unchanged and no ready budget implementation PR. #122 covers the budget ADR.

The real WordPress smoke was skipped. It requires LEV-003d on main and verified weekly Codex usage above 25%. Weekly usage left was unavailable.
