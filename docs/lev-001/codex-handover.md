# Codex test handover

This is the Brief 62 baseline, recorded on 14 December at `b05f291d`. Refresh the pending table against the last audited main and the exact open PR heads on 22 December. The [test matrix](test-matrix.md) is the map from acceptance requirements to evidence and audit risks.

## Run the suites

Install the frozen lockfile with the Node and pnpm versions pinned by the repository. Use a disposable PostgreSQL 17 cluster with UTF-8 for tests that use the database fixture. Point `DATABASE_URL` at that local cluster with permission to create fixture databases and roles.

```sh
pnpm install --frozen-lockfile
pnpm --filter @levyrail/adversarial test
pnpm --filter @levyrail/critical test
pnpm exec vitest run examples/examples.test.js
pnpm exec vitest run --config tests/adversarial/vitest.config.ts tests/adversarial/<suite>.test.ts
```

- **DB and worker (C2).** Run the adversarial package with PostgreSQL 17, then select the matching DB or worker suite from the matrix. Role coverage also uses `packages/db/test/{users-role,approver-role,admin-role}.pg.test.ts`; onboarding uses `packages/db/test/onboarding.pg.test.ts`.
- **Routes, contracts and verification (C3).** Read `apps/api/openapi.json` before using a route. Turn on suites only when the necessary fields and operations are implemented. Use local Playwright or Vitest fixtures as applicable. Run TS and Python against one shared fixture corpus when receipt libraries ship.
- **Examples and badge UI (C7 with the owner).** See [Examples](../../examples/README.md) for the mock loopback JS run and Python environment. Use [the badge implementation PR](https://github.com/mduchp2103-web/levyrail/pull/1262) for the UI gate.
- **Load (C2).** Start with [loopback smoke](../../tests/load/README.md) and its local SQL audit. C2 supplies the intended debut profile. Capture p95, failure and retry counts, and provider call totals using synthetic local data.

## Pending cases and maintainer

The names below refer to files under `tests/adversarial/`. For a pending branch, read the commit and OpenAPI before enabling a test. Keep test-only changes on the authorized paths.

| Suite                                                         | Coverage and activation                                                                                                                                                                                    | Maintainer |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `remote-mcp-oauth.test.ts`                                    | ADR-011a. Enable after remote authorize, token, resource binding and consent flows are implemented.                                                                                                        | C3         |
| `vat-input-boundary.test.ts`                                  | Keep the pure parser assertions running. Enable HTTP VAT input after the proposal field is implemented.                                                                                                    | C3         |
| `signed-receipt-contract.test.ts`                             | [#1319](https://github.com/mduchp2103-web/levyrail/pull/1319). Enable signed-byte, JWKS and parity cases after the SDK and receipt fields ship, and worker/storage cases after the signing functions ship. | C3 and C2  |
| `team-role-contract.test.ts`                                  | Branch `codex/lev-13-roles`. Activate HTTP role matrix and invitations/removal against implemented routes. Enable internal cases after #1362 merges.                                                       | C2 and C3  |
| Receipt anchoring (ADR-023)                                   | Create the suite once #1364 is merged. Enable offline proof, two-chain and worker checks as the verifier, storage and worker ship.                                                                         | C3 and C2  |
| `x402-chain-verification-contract.test.ts`                    | Branch `codex/lev-12-x402-chain`. Activate Base, Solana and wallet rollup cases independently as each reader and worker ships.                                                                             | C3         |
| `onboarding-contract.test.ts`, `agent-trust-contract.test.ts` | Branches `codex/lev-11-onboarding` and `codex/lev-11-agent-trust`. DB onboarding runs already. Enable HTTP onboarding and verified-rate cases after OpenAPI marks them implemented.                        | C3         |
| `wave2-feature-contract.test.ts`                              | Branch `codex/lev-13-wave2`. Enable each undo, webhook, export, policy and weekly-report group after the corresponding spec and implementation.                                                            | C3         |
| `wave2-connector-contract.test.ts`                            | Branch `codex/lev-13-wave2`. Use the shared fixtures and the provider's published spec. Add KSeF after ADR-021 approval and implementation.                                                                | C3         |
| `verified-badge-contract.test.ts`                             | Branch `codex/lev-10-verified-badge-contract`. Activate after #1262 merges, including the publication-withdrawal journey.                                                                                  | C7 and C3  |

Previously prepared `agency-sibling-boundary.test.ts`, `sealed-cms-integrity.test.ts` and `login-mail-failure-quota.test.ts` are on their Codex branches, with the run evidence linked in the matrix. The Claude MCP smoke follow-up is on `codex/lev-9-mcp-example`. Check the merge state before carrying them forward.

## Fixture notes

- The PostgreSQL fixture needs UTF-8 for normalization in client routes. SQL_ASCII failures are setup errors. A skipped `describePg` gives no database evidence.
- The auth quota is tied to a database hour. Use the existing hour-boundary handling and wait for the fixture sender to finish when asserting logs. For PostgreSQL, keep cluster-wide role changes isolated from parallel fixtures.
- Retain the five examples' loopback setup. The k6 target guard tests how the target is chosen. It gives no throughput or provider-cost evidence.
- Keep unpatched findings and unpublished red tests in the private channel. Public updates follow the [review checklist](../review-checklist.md) and use only finding ID, severity and owner. Use obviously synthetic constants and the disposable fixture stack.

## Inventory of merged Codex suite files

The lists below are current paths touched by merged Codex PRs and still present at this baseline. The [matrix](test-matrix.md) identifies the individual assertions and historical coverage.

### Adversarial · as scoped per scenario in the matrix

- [`tests/adversarial/action-transaction.test.ts`](../../tests/adversarial/action-transaction.test.ts)
- [`tests/adversarial/actions-cursor-boundary.test.ts`](../../tests/adversarial/actions-cursor-boundary.test.ts)
- [`tests/adversarial/anomaly-kill-switch.test.ts`](../../tests/adversarial/anomaly-kill-switch.test.ts)
- [`tests/adversarial/api-approval-binding.test.ts`](../../tests/adversarial/api-approval-binding.test.ts)
- [`tests/adversarial/api-cancel-race.test.ts`](../../tests/adversarial/api-cancel-race.test.ts)
- [`tests/adversarial/api-fixture.ts`](../../tests/adversarial/api-fixture.ts)
- [`tests/adversarial/api-idempotency.test.ts`](../../tests/adversarial/api-idempotency.test.ts)
- [`tests/adversarial/api-proposal-normalization.test.ts`](../../tests/adversarial/api-proposal-normalization.test.ts)
- [`tests/adversarial/api-tenant-isolation.test.ts`](../../tests/adversarial/api-tenant-isolation.test.ts)
- [`tests/adversarial/approval-binding.test.ts`](../../tests/adversarial/approval-binding.test.ts)
- [`tests/adversarial/approval-receipt.test.ts`](../../tests/adversarial/approval-receipt.test.ts)
- [`tests/adversarial/connector-accounts.test.ts`](../../tests/adversarial/connector-accounts.test.ts)
- [`tests/adversarial/delegated-after-merge.test.ts`](../../tests/adversarial/delegated-after-merge.test.ts)
- [`tests/adversarial/delegated-edge.test.ts`](../../tests/adversarial/delegated-edge.test.ts)
- [`tests/adversarial/erased-generic-observe.test.ts`](../../tests/adversarial/erased-generic-observe.test.ts)
- [`tests/adversarial/erased-receipt-api.test.ts`](../../tests/adversarial/erased-receipt-api.test.ts)
- [`tests/adversarial/erasure-signup-retry.test.ts`](../../tests/adversarial/erasure-signup-retry.test.ts)
- [`tests/adversarial/execution-token-rotation.test.ts`](../../tests/adversarial/execution-token-rotation.test.ts)
- [`tests/adversarial/f1b-read-port.test.ts`](../../tests/adversarial/f1b-read-port.test.ts)
- [`tests/adversarial/fixture.ts`](../../tests/adversarial/fixture.ts)
- [`tests/adversarial/idempotency.test.ts`](../../tests/adversarial/idempotency.test.ts)
- [`tests/adversarial/key-mode.test.ts`](../../tests/adversarial/key-mode.test.ts)
- [`tests/adversarial/mcp-action-page-projection.test.ts`](../../tests/adversarial/mcp-action-page-projection.test.ts)
- [`tests/adversarial/mcp-http.test.ts`](../../tests/adversarial/mcp-http.test.ts)
- [`tests/adversarial/mcp-rate-limit.test.ts`](../../tests/adversarial/mcp-rate-limit.test.ts)
- [`tests/adversarial/monthly-report.test.ts`](../../tests/adversarial/monthly-report.test.ts)
- [`tests/adversarial/notify.test.ts`](../../tests/adversarial/notify.test.ts)
- [`tests/adversarial/package.json`](../../tests/adversarial/package.json)
- [`tests/adversarial/period-budget.test.ts`](../../tests/adversarial/period-budget.test.ts)
- [`tests/adversarial/person-session-fixture.ts`](../../tests/adversarial/person-session-fixture.ts)
- [`tests/adversarial/policy-preview-window.test.ts`](../../tests/adversarial/policy-preview-window.test.ts)
- [`tests/adversarial/public-receipt-erasure.test.ts`](../../tests/adversarial/public-receipt-erasure.test.ts)
- [`tests/adversarial/publish-timeout.test.ts`](../../tests/adversarial/publish-timeout.test.ts)
- [`tests/adversarial/remote-mcp-oauth.test.ts`](../../tests/adversarial/remote-mcp-oauth.test.ts)
- [`tests/adversarial/rls-catalog.test.ts`](../../tests/adversarial/rls-catalog.test.ts)
- [`tests/adversarial/rls-write-catalog.test.ts`](../../tests/adversarial/rls-write-catalog.test.ts)
- [`tests/adversarial/sandbox-lifecycle.test.ts`](../../tests/adversarial/sandbox-lifecycle.test.ts)
- [`tests/adversarial/stripe-refund-edge.test.ts`](../../tests/adversarial/stripe-refund-edge.test.ts)
- [`tests/adversarial/telegram-lifecycle.test.ts`](../../tests/adversarial/telegram-lifecycle.test.ts)
- [`tests/adversarial/tenant-isolation.test.ts`](../../tests/adversarial/tenant-isolation.test.ts)
- [`tests/adversarial/tsconfig.json`](../../tests/adversarial/tsconfig.json)
- [`tests/adversarial/vat-input-boundary.test.ts`](../../tests/adversarial/vat-input-boundary.test.ts)
- [`tests/adversarial/verification-api-input.test.ts`](../../tests/adversarial/verification-api-input.test.ts)
- [`tests/adversarial/verification-role-boundary.test.ts`](../../tests/adversarial/verification-role-boundary.test.ts)
- [`tests/adversarial/verification-worker-disconnect.test.ts`](../../tests/adversarial/verification-worker-disconnect.test.ts)
- [`tests/adversarial/vitest.config.ts`](../../tests/adversarial/vitest.config.ts)
- [`tests/adversarial/wallet-concurrent-version.test.ts`](../../tests/adversarial/wallet-concurrent-version.test.ts)
- [`tests/adversarial/worker-fixture.ts`](../../tests/adversarial/worker-fixture.ts)
- [`tests/adversarial/worker-recovery.test.ts`](../../tests/adversarial/worker-recovery.test.ts)
- [`tests/adversarial/x402-failed-hold.test.ts`](../../tests/adversarial/x402-failed-hold.test.ts)
- [`tests/adversarial/x402-payment.test.ts`](../../tests/adversarial/x402-payment.test.ts)
- [`tests/adversarial/x402-wallet.test.ts`](../../tests/adversarial/x402-wallet.test.ts)

### Load · delegated traffic and database checks

- [`tests/load/README.md`](../../tests/load/README.md)
- [`tests/load/audit.sql`](../../tests/load/audit.sql)
- [`tests/load/delegated.js`](../../tests/load/delegated.js)
- [`tests/load/smoke.js`](../../tests/load/smoke.js)

### Examples · framework and client smoke

- [`examples/LICENSE`](../../examples/LICENSE)
- [`examples/README.md`](../../examples/README.md)
- [`examples/claude-mcp/.env.example`](../../examples/claude-mcp/.env.example)
- [`examples/claude-mcp/README.md`](../../examples/claude-mcp/README.md)
- [`examples/crewai-python/.env.example`](../../examples/crewai-python/.env.example)
- [`examples/crewai-python/README.md`](../../examples/crewai-python/README.md)
- [`examples/crewai-python/run.py`](../../examples/crewai-python/run.py)
- [`examples/examples.test.js`](../../examples/examples.test.js)
- [`examples/openai-agents-python/.env.example`](../../examples/openai-agents-python/.env.example)
- [`examples/openai-agents-python/README.md`](../../examples/openai-agents-python/README.md)
- [`examples/openai-agents-python/run.py`](../../examples/openai-agents-python/run.py)
- [`examples/python_workflow.py`](../../examples/python_workflow.py)
- [`examples/test_python_examples.py`](../../examples/test_python_examples.py)
- [`examples/typescript-sdk/.env.example`](../../examples/typescript-sdk/.env.example)
- [`examples/typescript-sdk/README.md`](../../examples/typescript-sdk/README.md)
- [`examples/typescript-sdk/run.js`](../../examples/typescript-sdk/run.js)
- [`examples/wordpress-agent/.env.example`](../../examples/wordpress-agent/.env.example)
- [`examples/wordpress-agent/README.md`](../../examples/wordpress-agent/README.md)
- [`examples/wordpress-agent/run.js`](../../examples/wordpress-agent/run.js)
