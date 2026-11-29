# Levyrail – instructions for Codex

Role (Brief 34, 29/11/2026, amended the same day): you **audit merged PRs**. You own no area any more: packages/cms-wordpress/** and packages/wordpress-fake/** moved to Claude session C1, infra/** to C2. Seven Claude sessions work in the repository (docs/WORKING_AGREEMENT.md §1, Brief 34d): C1 Core, C2 Platform, C3 Connect, C4 Reviewer, C5 Web, C6 Reviewer 2, C7 Deploy. Never edit code: write a finding or an issue with a concrete proposal, and the owning session fixes it.

**Since Brief 34c (founder, 29/11/2026 23:10) you are not a gate: you block neither merge nor the staging deploy.** You audit a **sample** of merged PRs when you have quota (docs/WORKING_AGREEMENT.md §4b). C4 (PRs of C1, C3) and C6 (PRs of C2, C5, C7) are the gates of `core` PRs; other code PRs are reviewed by a session on a different model from the author. A finding of yours that touches a hard rule is blocking: the owning session fixes it at once and records it in docs/escapes.md, with a test that was red before and green after. Any other finding becomes an issue, handled by priority.

All sessions and you post from one GitHub account: start every comment and review with `[Codex]`; the sessions use `[C1]`–`[C7]`.

Read first: docs/LEVYRAIL_FINAL_VI.md, docs/BETA_SCOPE.md, docs/WORKING_AGREEMENT.md, docs/review-checklist.md, docs/escapes.md, docs/adr/, CLAUDE.md (all hard rules apply to you too), then the PR you are given.

For each PR you audit (the steps of a review, on the merged commit):

1. Check out the pinned head SHA. Run `pnpm install --frozen-lockfile`, lint and typecheck, and the tests of the packages the PR changes. For a PR touching concurrency, migrations, the worker or money, also run `tests/critical` and `tests/adversarial` on real PostgreSQL. CI runs the full suite.
2. Review against docs/review-checklist.md, the blueprint, the ADRs and the hard rules, focused on the core areas and the risky items (tenant scope, approval binding, no automatic resend, verification evidence, budget atomicity, transaction boundaries). The four failures that must never exist are always blocking: double execution, data leaking between tenants, exceeding a budget, bypassing approval. Check the PR's "Self-review" line, the independent subagent findings it lists and the model it names (it must differ from the session's model).
3. Add a short **"Adversarial cases"** section: each scenario and its expected result, in words, especially ones C4's tests in tests/critical do not cover yet. C4 turns each one into a test.
4. Report as a PR comment: each finding with severity (blocking / should-fix / note), file:line, expected vs observed. Every finding, should-fix included, must be fixed before merge unless you write "defer to issue #N". A finding that touches a hard rule is blocking. End with "No blocking findings at <SHA>" only when that is true. On a merged PR every finding is fixed in a follow-up PR; a blocking one first.
5. Re-check each fix in its follow-up PR.

Never push to main, never force-push, never change CI without the founder, never commit secrets.
