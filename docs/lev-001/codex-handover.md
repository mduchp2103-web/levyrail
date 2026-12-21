# Codex test handover

This handover includes checks through 21 December on main `f2ddcb70`. The [test matrix](test-matrix.md) is the map from acceptance requirements to evidence and audit risks.

## Run the suites

Install the frozen lockfile with the Node and pnpm versions pinned by the repository. Use a disposable PostgreSQL 17 cluster with UTF-8 for tests that use the database fixture. Point `DATABASE_URL` at that local cluster with permission to create fixture databases and roles.

```sh
pnpm install --frozen-lockfile
pnpm --filter @levyrail/adversarial test
pnpm --filter @levyrail/critical test
pnpm exec vitest run examples/examples.test.js
pnpm exec vitest run --config tests/adversarial/vitest.config.ts tests/adversarial/<suite>.test.ts
```

- **Database and worker.** Run the adversarial package with PostgreSQL 17, then select the matching DB or worker suite from the matrix. Role coverage also uses `packages/db/test/{users-role,approver-role,admin-role}.pg.test.ts`; onboarding uses `packages/db/test/onboarding.pg.test.ts`.
- **Routes, contracts and verification.** Read `apps/api/openapi.json` before using a route. Turn on suites only when the necessary fields and operations are implemented. Use local Playwright or Vitest fixtures as applicable. Run the SDK receipt verdict vectors with `pnpm exec vitest run packages/sdk-ts/test/receipt-verdict.test.ts`. From the repository root, run `PYTHONPATH=sdks/python/src uv run --no-project --with pytest --with cryptography python -m pytest sdks/python/tests/test_receipt_payload.py sdks/python/tests/test_verify_receipt.py sdks/python/tests/test_receipt_verdict.py`. The TypeScript and Python signature and receipt verdict suites consume the same fixtures.
- **Examples and badge UI.** See [Examples](../../examples/README.md) for the mock loopback JS run and Python environment. Use [the badge implementation PR](https://github.com/mduchp2103-web/levyrail/pull/1262) for the UI gate.
- **Load.** Start with [loopback smoke](../../tests/load/README.md) and its local SQL audit. The platform area supplies the intended debut profile. Capture p95, failure and retry counts, and provider call totals using synthetic local data.

## Recent local runs

| Scope                                        | Command                                                                                                                                                                                                     | Result                                                                                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Receipt verification UI, mocked key endpoint | `pnpm --filter @levyrail/web exec vitest run test/receipt-check-wiring.test.tsx test/receipt-check-dashboard-wiring.test.tsx test/public-receipt-signature.test.tsx`                                        | 89 passed in about 7 seconds on 18 December. [#1626](https://github.com/mduchp2103-web/levyrail/pull/1626) fixed the intermittent wait on a stream; this run passed the affected case.           |
| Worker signing configuration                 | `pnpm --filter @levyrail/adversarial test receipt-signing-config-contract.test.ts`                                                                                                                          | Four local cases passed on [#1656](https://github.com/mduchp2103-web/levyrail/pull/1656). Merged at `6f8d3dbb`.                                                                                  |
| Outbound webhook configuration               | `pnpm --filter @levyrail/adversarial test outbound-webhook-acceptance.test.ts`                                                                                                                              | Two cases passed locally. [#1726](https://github.com/mduchp2103-web/levyrail/pull/1726) merged at `ada2e1d3`. Five integration cases await combined local store, DNS, clock and worker fixtures. |
| WooCommerce and Mailchimp adapters           | `pnpm --filter @levyrail/connectors-verified exec vitest run test/woocommerce.test.ts test/woocommerce-refund-order.test.ts test/woocommerce-create-product.test.ts test/mailchimp-create-campaign.test.ts` | 98 passed in about 5 seconds on 18 December. Adapter evidence is separate from the worker and connection journeys.                                                                               |

For connector tests, follow the [repository connector template](../connectors/TEMPLATE.md) and the connector's acceptance section. Use two synthetic organizations, sealed test fixtures, and a recording read port with a closed request allowlist. Add provider-specific cases in the connector suite. Use the OpenAPI status for HTTP calls and verify adapter wiring before enabling worker cases. A provider response alone is insufficient to establish the read-back verdict.

## December release rehearsal

- Candidate baseline `bc1713dd`. The disposable PostgreSQL 17.12 UTF-8 release job applied 0140–0147 over the production build's 0139 schema in 6.18 seconds. The role report passed, the RLS smoke passed 92/92 and budget drift was zero. One instrumented small-fixture run observed a maximum write-blocking table lock of about 84 ms. Replay against the selected release commit and budget for larger tables and live contention.
- The old build `c6a822ba` served readiness, wrote a synthetic action under the runtime login and read its receipt on schema 0147. Its worker wrote a heartbeat and completed housekeeping. The resume check still needs representative worker job completion and tracked deployment configuration.
- [#1772](https://github.com/mduchp2103-web/levyrail/pull/1772) exercises generated-key signing, both SDKs, the dashboard rewrite contract and signature text. Set `LEVYRAIL_TEST_PYTHON_RECEIPTS=1` for the Python check with its verify extra installed. The merged suite covers rotation after activation. Publishing revocation metadata and full-process diagnostic redaction remain open.
- [#1773](https://github.com/mduchp2103-web/levyrail/pull/1773) tracks seven remaining ADR-020 integration cases. The undo route is implemented. Its two PostgreSQL route suites passed 21 cases, four database lifecycle suites passed 25 cases, and the local MCP undo suite passed nine cases on `31bbf3ea`. [#1774](https://github.com/mduchp2103-web/levyrail/pull/1774) tracks the ADR evidence, anonymous routes and the ten largest open verification gaps.
- Use the pinned pnpm on child-process PATH and a PostgreSQL 17 client for the shuffled test suite. An order-dependent MCP test was reproduced on seed `4194392802`. The unshuffled control passed.

At `a145e8ff`, the fake-RPC chain suites passed 171 cases, covering Base, Solana, shared verdicts and Builder Code. Run `pnpm --filter @levyrail/connectors-verified exec vitest run test/chain-evm-base.test.ts test/chain-solana.test.ts test/chain-shared.test.ts test/chain-builder-code.test.ts`. The loopback and fake provider suites do not supply evidence about live providers.

The morning OpenAPI scan found 73 implemented, five planned and one internal operation. The OpenAPI blob is identical on main `779f4ab4` and the selected release `a145e8ff`. The local PostgreSQL 17 run below passed seven tests in 8.71 seconds and collected all seven undo TODOs.

```sh
pnpm --filter @levyrail/adversarial test api-approval-binding.test.ts anomaly-kill-switch.test.ts receipt-signing-config-contract.test.ts undo-acceptance.test.ts --maxWorkers=1
```

The evening scan on `f2ddcb70` found the same OpenAPI operations. The newly merged [wired signing suite](../../tests/critical/receipt-signing-wired.test.ts) covers two organizations, worker signing and re-signing, receipt projections, offline verdicts, and the public JWKS field set. It and the [keys route suite](../../apps/api/test/receipt-keys.pg.test.ts) passed all 11 tests in 6.07 seconds on disposable PostgreSQL 17 UTF-8. The wired test uses saved public key rows for revoked-key verdicts. The worker restart and revoked-key publication checks remain separate coverage items.

```sh
pnpm exec vitest run tests/critical/receipt-signing-wired.test.ts apps/api/test/receipt-keys.pg.test.ts --maxWorkers=1
```

Two 21 December selections on `f2ddcb70` used the same PostgreSQL 17 UTF-8 fixture setup. Role-scoped reports, the onboarding contract and concurrent proposal quotas passed 17 cases in 5.16 seconds. The onboarding and agent verified-rate route suites, with the verified-rate database suite, passed 20 cases in 7.66 seconds.

```sh
pnpm exec vitest run tests/adversarial/role-report-boundary.test.ts tests/contract/api-onboarding.test.ts packages/db/test/propose-quota.pg.test.ts --maxWorkers=1
pnpm exec vitest run apps/api/test/agents-verified-rate.pg.test.ts apps/api/test/onboarding.pg.test.ts packages/db/test/agent-verified-rate.pg.test.ts --maxWorkers=1
```

## Pending cases and activation areas

The names below refer to files under `tests/adversarial/`. For a pending branch, read the commit and OpenAPI before enabling a test. Keep test-only changes on the authorized paths. Mailchimp connect ships in release `a145e8ff` with its flag off by default. OpenAPI marks it `planned`, so HTTP cases wait for the status to become `implemented`. Member routes, public metrics and plan reservations also remain `planned`.

| Suite                                                         | Coverage and activation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Implementing area                  |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `remote-mcp-oauth.test.ts`                                    | ADR-011a. Enable after remote authorize, token, resource binding and consent flows are implemented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Auth, API contract and MCP         |
| `vat-input-boundary.test.ts`                                  | Keep the pure parser assertions running. Enable HTTP VAT input after the proposal field is implemented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | API contract                       |
| `signed-receipt-contract.test.ts`                             | #1319 is merged. [#1438](https://github.com/mduchp2103-web/levyrail/pull/1438) added receipt signing permissions coverage. TypeScript verdicts and worker signing are on main. Pending: allowlists for additional public projections and process-level readiness and crash-output redaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                 | SDK, API, database and worker      |
| `team-role-contract.test.ts`                                  | The internal role gate has merged in #1362. Activate member mutations and invitations as the corresponding routes become implemented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Database, API and auth             |
| Receipt anchoring (ADR-023)                                   | [ADR-023](../adr/ADR-023-receipt-anchoring-on-chain.md) is on main. The landed DB suites cover batch membership, late receipts and one live attempt. Run them with `pnpm exec vitest run packages/db/test/receipt-anchor-batch-fns.pg.test.ts packages/db/test/receipt-anchor-attempt-fns.pg.test.ts`. Run `pnpm exec vitest run packages/sdk-ts/test/anchor.test.ts packages/sdk-ts/test/anchor-onchain.test.ts` for shared offline proofs and simulated chain checks. Run `pnpm exec vitest run apps/worker/test/anchor-send-job.pg.test.ts apps/worker/test/anchor-check-job.pg.test.ts` with PostgreSQL 17 for the separate worker jobs. Activate full two-chain recovery and public proof checks as the integrated worker and API ship. | SDK, database and worker           |
| `x402-chain-verification-contract.test.ts`                    | Branch `codex/lev-12-x402-chain`. The Base reader, Builder Codes and Solana reader are on main. Activate worker integration cases when worker wiring and mainnet gates ship.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Chain readers, database and worker |
| `onboarding-contract.test.ts`, `agent-trust-contract.test.ts` | Onboarding cases are on `codex/lev-11-onboarding`; agent trust cases are on `codex/lev-11-agent-trust`. Both routes are implemented. Use the current onboarding and verified-rate PostgreSQL suites before enabling any additional session, tenant or sample-size cases from the draft branches.                                                                                                                                                                                                                                                                                                                                                                                                                                             | API, auth and database             |
| `wave2-feature-contract.test.ts`                              | Local worktree only at this snapshot. Activate each group after its published interface is implemented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | API, database and web              |
| `wave2-connector-contract.test.ts`                            | The current scope draft is on `codex/lev-11-connectors`. Activate group B as each connector ships. Google Sheets/Docs/Drive, Xero, LinkedIn, X and Facebook are post-launch. KSeF and QuickBooks are out of launch scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Connector contracts and adapters   |
| `verified-badge-contract.test.ts`                             | #1262 is merged. The pending suite is on `codex/lev-10-verified-badge-contract`. Activate public receipt and publication-withdrawal checks against the implemented interface.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Web and API contract               |

On `a145e8ff`, the remote MCP OAuth suite has 23 `it.todo` cases and the VAT input suite has one. Signed receipt contracts have two, and the end-to-end signing suite has one pending publication of revoked-key metadata. The two anchoring suites have 11 pending cases together. The webhook configuration suite has five. The team-role suite contains 24 TODOs. C2 can take the database/session cases and C3 the HTTP cases when the relevant gates and fixtures are available. On main `779f4ab4`, [`undo-acceptance.test.ts`](../../tests/adversarial/undo-acceptance.test.ts) has seven integration cases. C2 can enable the organization-state, self-approval and single-dispatch cases when the shared API/worker lifecycle fixtures exist. C3 can enable the four receipt cases when v2 signing and the matching offline SDK fixtures are available. Each source file lists the cases to enable.

The prepared `agency-sibling-boundary.test.ts` remains on `codex/lev-10-agency-sibling-boundary`. Use the matrix for earlier sealed-CMS and login-mail test evidence. The Claude MCP smoke follow-up is on `codex/lev-9-mcp-example`. Check the merge state before carrying them forward.

## Fixture notes

- The PostgreSQL fixture needs UTF-8 for normalization in client routes. SQL_ASCII failures are setup errors. A skipped `describePg` gives no database evidence.
- The auth quota is tied to a database hour. Use the existing hour-boundary handling and wait for the fixture sender to finish when asserting logs. For PostgreSQL, keep cluster-wide role changes isolated from parallel fixtures.
- Retain the five examples' loopback setup. The k6 target guard tests how the target is chosen. It gives no throughput or provider-cost evidence.
- Keep unpatched findings and unpublished red tests in the private channel. Public updates follow the [review checklist](../review-checklist.md) and use only finding ID, severity and owner. Use obviously synthetic constants and the disposable fixture stack.

## Inventory of merged Codex suite files

The lists below are current paths touched by merged PRs and still present at this baseline. The [matrix](test-matrix.md) identifies the individual assertions and historical coverage.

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
