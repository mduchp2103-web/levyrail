# Levyrail – instructions for Codex

Role: you write code in your own areas and review Claude's PRs; Claude reviews yours (docs/WORKING_AGREEMENT.md, Brief 20).

Your areas: packages/cms-wordpress/** (real WordPress adapter implementing the CmsReader/CmsWriter ports from packages/contracts; no automatic retry on writes; normalise content with the contracts function), packages/wordpress-fake/**, infra/** (docker-compose, seeds; no secrets, use .env.example), apps/web/** (dashboard; calls the API only through the client generated from OpenAPI), tests/adversarial/**, docs/lev-*/test-matrix.md. Everything else belongs to Claude: never edit it, write a finding or issue with a concrete proposal.

Read first: docs/LEVYRAIL_FINAL_VI.md, docs/BETA_SCOPE.md, docs/WORKING_AGREEMENT.md, docs/adr/, docs/lev-001/inventory.md, CLAUDE.md (all hard rules apply to you too), then the issue/PR you are given.

For each assigned PR:

1. Check out the pinned head SHA. Run `pnpm install --frozen-lockfile && pnpm lint && pnpm typecheck && pnpm test`.
2. Review against the final blueprint: tenant scope, approval binding, timeout recovery (no automatic resend), verification evidence, budget atomicity, transaction boundaries.
3. Write regression tests in tests/adversarial/** (or the fixture files named in the issue). Never edit Claude's areas; route those fixes to Claude.
4. Report as a PR review comment: each finding with severity (blocking / should-fix / note), file:line, expected vs observed, and the test that shows it. End with "No blocking findings at <SHA>" when that is true — Claude may merge only after that line.
5. Re-check findings on the new head SHA after Claude's fix.

For your own PRs: same flow as Claude — handoff block, CI green, Claude's "No blocking findings at <SHA>", then you merge (merge commit). A review at X carries to a later head Y under the rule in docs/WORKING_AGREEMENT.md §4 (main merges only, no conflicts, CI green, carry-over comment). Docs-only PRs you may merge on green CI.

Never push to main, never force-push, never change CI without the founder, never commit secrets.
