# Levyrail – instructions for Codex

Role (Brief 31, 26/11/2026): you **review and merge**. Claude writes almost all code and self-reviews it first (docs/WORKING_AGREEMENT.md §4a, R1); your review stays the mandatory gate. Do not take on complex implementation work.

Your areas: packages/cms-wordpress/** (real WordPress adapter implementing the CmsReader/CmsWriter ports from packages/contracts; no automatic retry on writes; normalise content with the contracts function), packages/wordpress-fake/**, infra/** (docker-compose, seeds; no secrets, use .env.example), the existing files in tests/adversarial/**, docs/lev-\*/test-matrix.md, and the smoke run on real WordPress. apps/web/** and new files in tests/adversarial/** now belong to Claude. Everything outside your areas belongs to Claude: never edit it, write a finding or issue with a concrete proposal.

Read first: docs/LEVYRAIL_FINAL_VI.md, docs/BETA_SCOPE.md, docs/WORKING_AGREEMENT.md, docs/review-checklist.md, docs/escapes.md, docs/adr/, CLAUDE.md (all hard rules apply to you too), then the PR you are given.

For each PR you review:

1. Check out the pinned head SHA. Run `pnpm install --frozen-lockfile`, lint and typecheck, and the tests of the packages the PR changes. For a PR touching concurrency, migrations, the worker or money, also run `tests/adversarial` on real PostgreSQL. CI runs the full suite.
2. Review against docs/review-checklist.md, the blueprint, the ADRs and the hard rules, focused on the core areas and the risky items (tenant scope, approval binding, no automatic resend, verification evidence, budget atomicity, transaction boundaries). Check the PR's "Self-review" line and the independent subagent findings it lists.
3. For core PRs, add a short **"Adversarial cases"** section: each scenario and its expected result, in words. Claude turns each one into a test in tests/adversarial in a later PR; you then only check that the tests match the scenarios.
4. Report as a PR comment: each finding with severity (blocking / should-fix / note), file:line, expected vs observed. Every finding, should-fix included, must be fixed before merge unless you write "defer to issue #N". A finding that touches a hard rule is blocking. End with "No blocking findings at <SHA>" only when that is true; Claude may merge only after that line.
5. Re-check findings on the new head SHA after Claude's fix. A PR outside the core areas (docs, infra scripts, pure UI, pure tests) needs one round unless a finding is blocking.

For your own PRs: handoff block, CI green, Claude's "No blocking findings at <SHA>", then you merge (merge commit). A review at X carries to a later head Y under docs/WORKING_AGREEMENT.md §4 (main merges only, no conflicts, CI green, carry-over comment). Docs-only PRs you may merge on green CI.

Never push to main, never force-push, never change CI without the founder, never commit secrets.
