# tests/critical — the failures that must never exist

Owner: C4 (docs/WORKING_AGREEMENT.md §1). Real PostgreSQL, two tenants, two sites. Runs on every
PR through `pnpm test` (workspace package `@levyrail/critical`).

| File                            | Failure                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `double-execution.test.ts`      | An action executed twice                                                      |
| `tenant-leak.test.ts`           | Data leaking between tenants                                                  |
| `budget.test.ts`                | A budget exceeded                                                             |
| `approval-bypass.test.ts`       | The approval step bypassed                                                    |
| `receipt-signing.test.ts`       | A false or cross-tenant receipt signature                                     |
| `receipt-signing-wired.test.ts` | The same, through the worker's signing job, both receipts and the SDK verdict |

Rules:

- A red test here is a bug in the source: the owner of the source fixes it. Nobody edits a test
  to make it pass (CLAUDE.md rule 9).
- A feature that does not exist yet has an `it.todo` naming its ticket and ADR. C4 turns it into
  a real test when the PR that adds the feature merges. No `it.todo` may remain on 17 Dec 2026.
- `tenant-leak.test.ts` fails for every route of `apps/api/openapi.json` with a path parameter
  that is in none of its sweep tables: a new route shows up there by itself, as a red test.
- `propose-hung-cms-pool.test.ts` runs `POST /v1/actions` on a pool of two connections with three
  hanging CMS reads (#602, #323): a slow customer site must hold no connection of the shared pool.
- Sources: the existing `tests/adversarial/**` (kept unchanged), the "Adversarial cases" in
  Codex's reviews, and the ADRs.
