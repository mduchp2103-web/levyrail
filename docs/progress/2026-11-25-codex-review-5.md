# Codex review progress — 2026-11-25 (Brief 26-1)

## Exact-head verdicts

| PR and head                                      | Checks                                                                       | Verdict                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #91 · `58d3cd75cc93cc1d2cdd55637ce05a2c543b2faf` | Frozen install, lint, typecheck and 1,146 tests passed with PostgreSQL 17.12 | Blocking. Cancel must respect the result of the guarded dispatch-job update and preserve the claim when it wins. Normalize title and body before applying character limits. [Review](https://github.com/mduchp2103-web/levyrail/pull/91#issuecomment-7165251457) · [Test follow-up](https://github.com/mduchp2103-web/levyrail/pull/91#issuecomment-7166022446) |
| #98 · `a9a5efd1f83d65713d25d646c259b023a2dc6184` | Frozen install, lint, typecheck and 1,151 tests passed with PostgreSQL 17.12 | Blocking. Read the action, approval, events and reconciliation jobs from one database snapshot. [Review](https://github.com/mduchp2103-web/levyrail/pull/98#issuecomment-7165579849) · [Test description](https://github.com/mduchp2103-web/levyrail/pull/98#issuecomment-7165975669)                                                                           |

## API regression tests

#66 merged before expansion. Draft #102 targets #91 at head `a61f2b9e084bab4943c2587c3701db55244c79b6`. Its five new TypeScript test files and one fixture use the existing adversarial workspace with real PostgreSQL, two tenant organizations and two test sites, plus a parent organization for the agency-key check. [Draft #102](https://github.com/mduchp2103-web/levyrail/pull/102)

- Tenant and same-org agent scope, identical generic 404 bodies, strict principal fields and key scopes.
- Concurrent workflow and proposal duplicates, per-agent keys, replay after expiry, changed payload and a single approval and dispatch job on concurrent decisions.
- Committed expiry, stale snapshot rejection and the cancel-versus-claim invariant.
- Equivalent NFC titles at the normalized limit and the over-limit control.

Focused checks passed ESLint and TypeScript. The PostgreSQL 17.12 run passed eight of nine tests. The equivalent-title case remains red against #91. The ordinary cancellation race check passed in this run and leaves the narrower reviewed race open. The read-side test branch work waits for #98 to retarget to main.

## Founder questions

None.
