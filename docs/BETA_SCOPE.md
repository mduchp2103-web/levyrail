# Levyrail beta scope (v3)

Decided by the founder on 2026-11-28/29 (Brief 34); schedule (§2) and ownership note (§3) replaced by Brief 40 (2026-12-03, issue #278 comment 7390521569). Replaces v1 (Brief 20, 2026-11-24). This
file is the reference for scope and dates; where it differs from the blueprint
(docs/LEVYRAIL_FINAL_VI.md) on scope, this file wins. The blueprint and the ADRs still define
the action-control contracts, and the 16 hard rules of CLAUDE.md are unchanged.

## 1. Direction

1. **What Levyrail is.** The action and cost control layer for AI agents: policy → budget hold →
   approval → execution → verification → cost settlement → receipt, joined by one `action_id`.
2. **Open beta, self sign-up, for everyone.** Dates: §2 (Brief 40).
3. **Customers get delegated mode only.** The customer's agent executes the action itself.
   Levyrail holds no customer funds, holds no customer passwords or tokens, and makes no model
   calls on a customer's behalf. Managed mode (Levyrail executes, e.g. WordPress publishing) is
   for the internal demo only.
4. **Connected in under 10 minutes:** magic link → sample workspace → API key → sample workflow.
5. **Available on launch day:**
   - REST API;
   - Python SDK and TypeScript SDK (generated from the OpenAPI document);
   - a basic MCP server (`propose_action`, `check_budget`, `get_receipt`);
   - an n8n node;
   - HTTP/webhook templates for Make, Zapier and LangChain.
6. **Verification:** WordPress, public URL, and a generic HTTP check. Anywhere else the receipt
   says the outcome is **self-reported by the customer**; it is never shown as verified (hard
   rule 6).
7. **Free tier:** a daily action quota, rate limits per API key and per IP, Cloudflare
   Turnstile, account lock.
8. **Launch sentence:** "Works with any agent that can make an HTTP call. Native n8n and Python,
   more coming." No claim of supporting every platform, and no tax, invoice, legal or compliance
   claim (hard rule 10).
9. **Multi-tenant from day one** (hard rule 16): no code assumes a single org, client, site,
   user or model; every test touching tenant data uses at least two tenants and two sites.

### Cut from the beta

Managed mode for customers · the credential store (LEV-007) · billing (LEV-011) · LEV-004c
(content generation through the gateway) · Creator/Hub no-code · digitally signed receipts ·
official Make and Zapier apps · an MCP proxy · public receipts (`GET /public/receipts/{public_id}`,
ADR-005 §2.11, table `receipt_publications`, #191): after the debut (founder, #278 7413430256), no
migration before 17 Dec; the web page `/r/…` stays on the fake until then.

### Four failures that must never exist (every PR)

1. An action executed twice.
2. Data leaking between tenants.
3. A budget exceeded.
4. The approval step bypassed.

`tests/critical/**` (C4) holds the tests for these four; it runs on every PR.

## 2. Schedule (v3, Brief 40 §6)

| Dates           | Milestone                                                                                                                                                                                                                                                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Until 17 Dec    | Core complete: LEV-012 slices S4–S7, route A5 (delegated actions, execution token, result, resolution, `GET /v1/budget`), LEV-013 verifiers, LEV-004 cost. API contract frozen 7–8 Dec (OpenAPI + `docs/api-spec-v1.md`; after that only new endpoints or optional fields, a change of meaning goes to `/v2`). `tests/critical` has no `it.todo` left on 17 Dec |
| 18 – 21 Dec     | Staging e2e and load test (k6) on Render; feature work starts in parallel. End-to-end and load pass on staging by 21 Dec                                                                                                                                                                                                                                        |
| 18 Dec – 18 Jan | **Seven debut features**: (1) connectors Shopify, Notion, Stripe refund, Gmail, Slack; (2) approval over Telegram and Slack; (3) white-label report; (4) anomaly alert and automatic kill switch; (5) sandbox / replay; (6) x402 wallet spending limit; (7) VAT receipt level 1                                                                                 |
| 19 – 24 Jan     | One audit by Fable                                                                                                                                                                                                                                                                                                                                              |
| 25 – 28 Jan     | Fixes and landing page                                                                                                                                                                                                                                                                                                                                          |
| **~29 Jan**     | **Debut**                                                                                                                                                                                                                                                                                                                                                       |

Cut-off **10 Jan** (proposal, waiting for the founder): a debut feature that has not started by that date moves to after the debut.

Schedule through Brief 34 (30 Nov – 24 Dec, open beta 22–24 Dec) is superseded by the table above.

## 3. Tickets

Owners are the Claude sessions of docs/WORKING_AGREEMENT.md §1 (C1 Core, C2 Platform, C3
Connect, C4 Reviewer; from 30/11, Brief 34d: C5 Web, C6 Reviewer 2, C7 Deploy). Gates: §4 and §4b
of that file. Owner column below as of 29/11; since 34d new work in `apps/web` goes to C5
(LEV-005 dashboard, LEV-010 pages), render.yaml/deploy/infra to C7 (LEV-005 deploy), and the
end-to-end part of LEV-018 to C6.

**Since Brief 40 (3 Dec):** C1 Core (critical path only: LEV-012, LEV-013, LEV-004), C2 Platform + Web (auth, CI, infra, staging, runbook and all of `apps/web`, taking C5's and C7's areas), C3 Connect (also route A5 on each C1 slice), C4 Reviewer (the `core` gate for C1, C2 and C3; `tests/critical`). C5, C6 and C7 are no longer active. In the Owner column below read C5, C7 as C2 and C6 as C4.
Old IDs are kept where they still fit. LEV-012 to LEV-018 are new in v2 (IDs confirmed by the founder on 29/11); the exact split of
ADR-006 to ADR-008 belongs to C1.

| Ticket   | Scope in the beta                                                                                                                                                                           | Owner  | Status / milestone                                                                     | Acceptance                                                                                                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LEV-001  | ADR-001, direction docs, test matrix                                                                                                                                                        | —      | Done                                                                                   | —                                                                                                                                                                                                                                                  |
| LEV-002  | Actions and approvals: data layer and API routes                                                                                                                                            | C1     | Done                                                                                   | —                                                                                                                                                                                                                                                  |
| LEV-003  | Managed execution: worker, recovery, verifier, WordPress adapter (now internal demo only)                                                                                                   | C1     | Done                                                                                   | —                                                                                                                                                                                                                                                  |
| LEV-004  | Budget and cost: 004a (gateway) and the 004b schema are done; remaining: cost write functions and the four cost values on the receipt (docs/lev-004/spec.md §9, items 2–3)                  | C1     | 8–17 Dec                                                                               | Concurrent requests at the limit: the budget is never exceeded; a hold is released exactly once; pending cost never shown as 0; amounts in bigint micro-units                                                                                      |
| LEV-004c | Content generation through the gateway                                                                                                                                                      | —      | **Deferred**                                                                           | —                                                                                                                                                                                                                                                  |
| LEV-005  | 005a: tax code to `archive/`; staging and production deploy on Render (`render.yaml`, start-up refusal, `/ready`); dashboard in `apps/web`; internal managed WordPress demo                 | C2     | Staging 18–21 Dec                                                                      | Staging runs a `main` SHA with CI green; the runtime role cannot run DDL; the dashboard shows another tenant's action as the API's 404                                                                                                             |
| LEV-006  | Self sign-up: magic link, session, sample workspace, API key (ADR-005)                                                                                                                      | C2     | 8–17 Dec                                                                               | A new user goes from magic link to a first proposed action in under 10 minutes; a user sees only their own orgs; two-tenant tests                                                                                                                  |
| LEV-007  | Credential store, automatic draft pool                                                                                                                                                      | —      | **After beta**                                                                         | —                                                                                                                                                                                                                                                  |
| LEV-008  | Free tier: daily action quota, rate limits per key and per IP, Cloudflare Turnstile, account lock                                                                                           | C2     | Server done (operator lock script: infra/ops/account-lock.sh); staging check 18–21 Dec | Over quota or over rate → refused before any work is done; limits hold across restarts and replicas                                                                                                                                                |
| LEV-009  | Kill switch (C1); readiness, monitoring and alerts (C2)                                                                                                                                     | C1, C2 | 8–21 Dec                                                                               | The kill switch stops every new execution token and every dispatch within one poll                                                                                                                                                                 |
| LEV-010  | Terms of use and privacy policy pages in `apps/web` (text written by the founder outside the repository); an operator script that deletes a customer's data on a request received by e-mail | C2     | Before debut (~29 Jan)                                                                 | Pages render the founder's text unchanged; the script deletes one customer's data and nobody else's (two tenants), leaves no personal data, keeps the append-only ledgers consistent (crypto-shredding where needed), and logs who ran it and when |
| LEV-011  | Billing, plans                                                                                                                                                                              | —      | **After beta**                                                                         | —                                                                                                                                                                                                                                                  |
| LEV-012  | Delegated mode: policy decision, budget hold, approval, execution token, result report, cost settlement, receipt (ADR-006 to ADR-008)                                                       | C1     | ADRs 5 Dec; code 17 Dec                                                                | A token is usable once; concurrent token requests grant one; UNKNOWN is never re-issued automatically; a reported cost above the reservation never passes silently; approval binds a snapshot                                                      |
| LEV-013  | Verifiers for delegated results: WordPress, public URL, generic HTTP check; otherwise "self-reported"                                                                                       | C1     | 8–17 Dec                                                                               | VERIFIED only with stored evidence from an independent read; a self-reported result is never shown as verified                                                                                                                                     |
| LEV-014  | Public API v1 contract: public request/response schemas, OpenAPI, `docs/api-spec-v1.md`, contract tests                                                                                     | C3     | **Frozen 7–8 Dec**                                                                     | OpenAPI in sync with the routes; contract tests fail on any change of meaning                                                                                                                                                                      |
| LEV-015  | Python SDK and TypeScript SDK generated from OpenAPI                                                                                                                                        | C3     | 8–17 Dec                                                                               | The sample workflow passes against the local stack with each SDK                                                                                                                                                                                   |
| LEV-016  | Basic MCP server: `propose_action`, `check_budget`, `get_receipt`                                                                                                                           | C3     | 8–17 Dec                                                                               | The three tools work against the local stack; tenant scope comes from the API key only                                                                                                                                                             |
| LEV-017  | n8n node; HTTP/webhook templates for Make, Zapier, LangChain; `docs/integrations/**`                                                                                                        | C3     | 8–17 Dec                                                                               | Each template completes the sample workflow against the local stack                                                                                                                                                                                |
| LEV-018  | Release checks: `tests/critical` (the four failures), end-to-end on docker compose and staging, load test (k6), demo video (script written by the founder, delivered before 18 Dec)         | C4     | 17 Dec / 21 Dec                                                                        | No `it.todo` left in `tests/critical` on 17 Dec; e2e and load pass on staging on 21 Dec (p95 < 500 ms for propose/token/result at 50 req/s for 10 minutes; none of the four failures)                                                              |
