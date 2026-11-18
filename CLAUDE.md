# Levyrail – rules for Claude Code

Levyrail is the tax, invoicing and audit layer for payments made by AI agents, on every payment protocol.
Accuracy of money and tax is the top priority.

## Hard rules

1. Money is never a JS `number`. Amounts are `bigint` in the asset's smallest unit; rates and tax amounts are exact rationals from `packages/money`.
2. No rounding anywhere except `roundToScale` in `packages/money`, and only where law requires a figure in currency units (invoice and return totals).
3. Every tax rule must have a `rule_id`, a legal basis, an official source link, and at least one test scenario.
4. The ledger is append-only: never UPDATE or DELETE ledger rows.
5. No code before the module's spec and tests are agreed.
6. Never edit a test to make it pass. If a test looks wrong, stop and ask.
7. Never commit secrets or private keys. Levyrail never holds customer funds or keys.
8. Small pull requests (under ~400 changed lines), one module per session.
9. Before saying a task is done: `pnpm lint && pnpm typecheck && pnpm test` must all pass.
10. Explain each pull request in plain Vietnamese in its description, so the founder can review it.
11. Sessions may merge their own pull requests only when CI is green on the exact head commit, after merging the latest main; use merge commits, never squash; never push to main; if main goes red, fixing it comes first. Leave a PR open with the question in its description when a test looks wrong, a legal value cannot be verified, or a founder decision is needed.
