# Codex review progress — 2026-11-27

- **#162** at `327bc5d2ca70c044320f83060ac5b56e47f83179` cleared both blockers. The database uses transaction IDs for evidence. System metering requires linked usage, and operator metering requires a same-org decision and an exact-cap entry linked to it. The approved fixture change retained every assertion. Exact-head CI, scoped checks and 27 PostgreSQL 17 tests in the adversarial suite passed. One existing DB property test timed out in the first local run and passed in an isolated rerun with its original timeout. [Verdict](https://github.com/mduchp2103-web/levyrail/pull/162#issuecomment-7214848273)
- **#163** at `e8d29f7b74a39a8aa4d938996868d57ecc0c99fa` passed with the fixed base. The regenerated snapshot links to 0022 and retains its schema. Exact-head CI, scoped checks, 33 focused DB tests and 27 PostgreSQL 17 adversarial tests passed. [Verdict](https://github.com/mduchp2103-web/levyrail/pull/163#issuecomment-7214927264)
- **#165** at `eeb3287635810307dd08fdc75310cc6d82f972ae` was reviewed after merge on green exact-head CI. ADR-005 and the public route must require the client's recorded publication selection. The review also calls out secret scoping, migration readiness under the runtime role, and production sign-in settings. [Findings](https://github.com/mduchp2103-web/levyrail/pull/165#issuecomment-7215054110)

## Adversarial cases

- System metering refuses an entry with no linked usage or usage from another transaction. Operator metering refuses the wrong amount, reason, note or decision reference and accepts a valid recorded exact-cap decision.
- An eventless quote accepts only CREATED and cannot be bound. Valid issued quotes still follow expiry and use-count checks.
- An otherwise eligible public receipt returns the generic 404 until the client's operator selects it for publication.

Weekly Codex usage remaining was unavailable.
