# Levyrail – rules for Claude Code

Levyrail is an action control layer for AI agents: every agent action goes policy → approval → execution → independent verification → cost, and ends in one auditable receipt. Source of truth: docs/LEVYRAIL_FINAL_VI.md and docs/adr/. Goal: a live portfolio demo (one real WordPress workflow).

## Hard rules

1. Money is never a JS `number`. Amounts are `bigint` in micro-units (1e-6) of one currency; use `packages/money`. Round only there: up when computing a cost cap, and only for display in the UI.
2. Tenant scope (org, client, agent) comes from the credential, never from the request body. Default deny. Every new table has RLS, a same-tenant check for parent references, and a two-tenant test.
3. Events are append-only. A state change, its event and its job/outbox row commit in one transaction.
4. An approval is bound to a versioned snapshot hash. Any change to content, target or draft version before dispatch makes it INVALIDATED.
5. Never automatically resend a mutating external call whose outcome is unknown. Record the attempt before the call; recover by read-only reconciliation; otherwise leave UNKNOWN for manual review.
6. VERIFIED needs stored evidence from an independent read. HTTP 200 from the executor is not verification. Missing evidence → UNKNOWN.
7. Estimated, reserved, metered and reconciled cost are different values. Pending cost is never shown as 0. Usage is recorded once per provider request ID.
8. No code before the ticket's spec and tests are agreed. Changing an API, schema or receipt meaning needs an ADR first.
9. Never edit a test to make it pass. If a test looks wrong, stop and ask.
10. Never commit secrets. Levyrail holds no customer funds and makes no tax, invoice or compliance claims.
11. One ticket per PR (ID in the title), under ~400 changed lines.
12. Before saying a task is done: `pnpm lint && pnpm typecheck && pnpm test` pass.
13. PR description: plain Vietnamese for the founder, plus the English handoff block from docs/lev-001/handoff-template.md for Codex.
14. Merge: Claude may merge its own PR (merge commit, never squash) only when CI is green on the exact head after merging latest main AND either the PR changes docs only or Codex has reviewed it with no open blocking finding. Never push to main. If main is red, fixing it comes first. Otherwise leave the PR open with the question.
15. Ownership: Claude owns source and module unit tests. Codex owns tests/adversarial/** and fixtures assigned in the issue. One editor per module at a time.
