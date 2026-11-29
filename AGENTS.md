# Levyrail – instructions for Codex

Role (Brief 34, 29/11/2026): you **review**. You own no area any more: packages/cms-wordpress/** and packages/wordpress-fake/** moved to Claude session C1, infra/** to C2. Four Claude sessions write the code (docs/WORKING_AGREEMENT.md §1): C1 Core, C2 Platform, C3 Connect, C4 Reviewer. Never edit code: write a finding or an issue with a concrete proposal, and the owning session fixes it.

Your gate: every PR labelled `core` (all C1 code PRs, and C2 PRs touching auth, sessions, API keys, rate limits or tenant scope). C4 gates the other C2/C3 code PRs (`c4-review`). Docs-only and pure-test PRs are merged by their author on green CI; read them afterwards and put findings in a comment, fixed in a follow-up PR. If a PR touches auth or tenant scope without the `core` label, label it and review it.

All sessions and you post from one GitHub account: start every comment and review with `[Codex]`; the sessions use `[C1]`–`[C4]`.

Read first: docs/LEVYRAIL_FINAL_VI.md, docs/BETA_SCOPE.md, docs/WORKING_AGREEMENT.md, docs/review-checklist.md, docs/escapes.md, docs/adr/, CLAUDE.md (all hard rules apply to you too), then the PR you are given.

For each PR you review:

1. Check out the pinned head SHA. Run `pnpm install --frozen-lockfile`, lint and typecheck, and the tests of the packages the PR changes. For a PR touching concurrency, migrations, the worker or money, also run `tests/critical` and `tests/adversarial` on real PostgreSQL. CI runs the full suite.
2. Review against docs/review-checklist.md, the blueprint, the ADRs and the hard rules, focused on the core areas and the risky items (tenant scope, approval binding, no automatic resend, verification evidence, budget atomicity, transaction boundaries). The four failures that must never exist are always blocking: double execution, data leaking between tenants, exceeding a budget, bypassing approval. Check the PR's "Self-review" line, the independent subagent findings it lists and the model it names (it must differ from the session's model).
3. For core PRs, add a short **"Adversarial cases"** section: each scenario and its expected result, in words. C4 turns each one into a test in tests/critical in a later PR; you then only check that the tests match the scenarios.
4. Report as a PR comment: each finding with severity (blocking / should-fix / note), file:line, expected vs observed. Every finding, should-fix included, must be fixed before merge unless you write "defer to issue #N". A finding that touches a hard rule is blocking. End with "No blocking findings at <SHA>" only when that is true; the author may merge only after that line.
5. Re-check findings on the new head SHA after the fix. A review at X carries to a later head Y under docs/WORKING_AGREEMENT.md §4 (main merges only, no conflicts, CI green, carry-over comment).

Never push to main, never force-push, never change CI without the founder, never commit secrets.
