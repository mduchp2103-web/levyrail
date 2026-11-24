# Levyrail beta scope

Decided by the founder on 2026-11-24 (Brief 20). This file is the reference for scope; the
blueprint (docs/LEVYRAIL_FINAL_VI.md) still defines the action-control contracts.

## 1. Direction

1. **Goal: a real beta for many customers.** The portfolio demo (LEV-005) is a milestone, not
   the end.
2. **Free until the end of September 2027; paid from October 2027.**
   - While free: no payment code. Each customer has a usage quota so Levyrail controls its own
     model and server costs.
   - Billing (LEV-011) is prepared from July 2027.
   - From now on, metering and the cost ledger must be exact enough to bill from later.
3. **Multi-tenant from day one.** No code may assume a single org, client, site, user or model.
   Secrets only through `credential_ref`, decrypted on the server. Configuration only from
   environment variables. Every test touching tenant data uses at least two tenants and two
   sites (CLAUDE.md rule 16).
4. **Two AIs write code**, each in its own area, and review each other
   (docs/WORKING_AGREEMENT.md §1, §4).

## 2. Tickets

| Ticket  | Claude                                                                                                               | Codex                                                                      | Milestone                   | Acceptance                                                                                                                                                                                                                                            |
| ------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LEV-001 | ADR-001 (#55), direction docs                                                                                        | Review #55, test matrix                                                    | Contracts agreed            | ADR-001 Accepted and merged; CLAUDE.md, AGENTS.md, WORKING_AGREEMENT, this file merged; test matrix in `docs/lev-001/test-matrix.md`                                                                                                                  |
| LEV-002 | Migration and data layer for actions/approvals (002a), API routes (002b); `CmsReader`/`CmsWriter` ports in contracts | Adversarial tests for 002a/002b; `infra/` docker-compose; `wordpress-fake` | Action + approval work      | Blueprint §7 cases for intent change, same idempotency key, approval expiry, tenant A with B's ids and rollback pass with two tenants and two sites; every wrong scope → 403, other tenant → 404, replay → same response; OpenAPI in sync with routes |
| LEV-003 | Worker, jobs, recovery, verifier                                                                                     | Real `cms-wordpress` adapter; smoke on WordPress in compose                | Publish and verify for real | "CMS published but timeout / worker restart" keeps the fake's write counter at one; verifier stores evidence and shows VERIFIED / FAILED / UNKNOWN independently of execution; smoke publishes one post on each of two compose sites                  |
| LEV-004 | Budget, model gateway (Anthropic API), cost on the receipt                                                           | Concurrency tests for budgets, late or duplicate usage                     | Costs correct               | Concurrent requests at the limit: at most one granted; reservation released exactly once on expiry; usage recorded once per provider request id; pending cost never shown as 0; cost in bigint micro-units                                            |
| LEV-005 | Deploy API and worker; archive the tax code (separate PR)                                                            | `apps/web` dashboard and public receipt; README, diagram, video            | **Live demo**               | The five release conditions of blueprint §8                                                                                                                                                                                                           |
| LEV-006 | API auth (sessions, users, memberships, inviting approvers)                                                          | Sign-up, sign-in, invite screens                                           | Beta                        | A user only sees orgs they are a member of; an invited approver can decide only for that client; two-tenant tests                                                                                                                                     |
| LEV-007 | Encrypted credential store (PII-vault pattern), automatic draft pool                                                 | Connect-WordPress screen, connection check                                 | Beta                        | Credentials never stored or logged in clear; a customer connects a site and gets a draft pool without manual SQL                                                                                                                                      |
| LEV-008 | Free quota per customer, rate limits, model cost cap                                                                 | Quota and usage screen                                                     | Beta                        | Over quota → request refused before any model call; usage per customer visible and equal to the cost ledger                                                                                                                                           |
| LEV-009 | Monitoring, alerts, kill switch                                                                                      | Backup and restore test in `infra/`, runbook                               | Beta                        | Kill switch stops all dispatch within one poll; a restore from backup passes the test suite                                                                                                                                                           |
| LEV-010 | Data deletion on request (API)                                                                                       | Terms, privacy, DPA pages (drafts, founder approves)                       | **Open beta**               | Deleting a customer's data leaves no personal data, keeps the append-only ledgers consistent (crypto-shredding where needed)                                                                                                                          |
| LEV-011 | Billing (Stripe), plans                                                                                              | Plans and payment screens                                                  | Paid from 2027-10           | Invoices match the cost ledger; no charge before 2027-10-01                                                                                                                                                                                           |

**Dependencies.** Codex builds `cms-wordpress` after the `CmsReader`/`CmsWriter` ports are
merged (first PR of LEV-002a); before that, `infra/` and `wordpress-fake`. `apps/web` starts
after the LEV-002b OpenAPI is merged; before that, Codex writes ADR-002 (dashboard stack;
default proposal React + Vite + TypeScript SPA calling the API) and Claude reviews it.
