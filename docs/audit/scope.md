# Audit 16/12 — scope

Owner: C4. This is the input for the independent audit of 16 Dec 2026. It lists what an attacker can reach, the invariants that must hold, which files to read first, and the questions that are still open.

- **Audit SHA:** the `main` commit pinned on the morning of 16/12. It is written here when the audit starts.
- **What the audit reads:** the code at that SHA, this file, and [the Codex test matrix](../lev-001/test-matrix.md) with its runtime follow-ups of 7/12 and 8/12.
- **What the audit does not repeat:** the matrix already lists evidence. The audit does not re-test that evidence; it looks for what the matrix does not cover.

**Out of scope**

- Billing and tax claims: Levyrail makes none (CLAUDE.md rule 10).
- Render and Cloudflare account settings: their owner is the founder.
- The landing pages (`apps/web` static pages), except their CSP.

## 1. Attack surface

Every row is reachable from the internet on staging. "Generic 404" means that a foreign id, a wrong secret or a missing object gets the same byte-for-byte answer as an unknown id (rule 2).

### 1.1 Public API (`apps/api`, Hono)

**Middleware order is in `apps/api/src/app.ts`:**

1. the error counter (`*`);
2. the session tag (`/v1/*`);
3. the request deadline (the kill-switch POST gets its own budget);
4. the `closed` gate (`/v1/*` and `/public/*`);
5. the per-IP rate limit: bucket `ip` on `/v1/*`, bucket `ip_public` on `/public/*`.

**Auth classes**

- **none:** no credential.
- **agent:** an agent API key, `Bearer lr_…`.
- **human:** a human key or a session cookie.
- **secret:** a shared secret in a header.

| Area                                         | Routes                                                                                                          | Auth                                                                                | Main files                                                                                       | Existing tests                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Liveness                                     | `GET /health`, `GET /ready`                                                                                     | none                                                                                | `app.ts`, `ready.ts`, `startup.ts`                                                               | `apps/api/test`                                                         |
| Sign-in by magic link                        | `POST /v1/auth/magic-link`, `POST /v1/auth/magic-link/verify`                                                   | none + human check (Turnstile)                                                      | `auth/magic-link*.ts`, `auth/human-check.ts`, `auth/rate-limit.ts`                               | `tests/adversarial/api-sign-in-keys`, `api-session-csrf`                |
| OAuth sign-in                                | `GET /v1/auth/providers`, `POST /v1/auth/oauth/:provider/start`, `GET …/callback`                               | none, then state + PKCE                                                             | `auth/oauth-login.ts`, `packages/oauth-core/**`                                                  | ADR-011 tests in `apps/api/test`                                        |
| Session                                      | `GET`/`DELETE /v1/session`                                                                                      | cookie                                                                              | `auth/session.ts`, `auth/session-cookie.ts`, `role-guard.ts`                                     | `api-session-csrf`                                                      |
| API keys                                     | `GET`/`POST /v1/api-keys`, `POST /v1/api-keys/:id/revoke`                                                       | human                                                                               | `auth/api-keys.ts`, `apps/api/src/duplicate-keys.ts`                                             | `key-mode`, `api-sign-in-keys`                                          |
| Propose                                      | `POST /v1/actions`, `POST /v1/workflows`                                                                        | agent                                                                               | `routes/actions.ts`, `packages/actions-core/**`                                                  | `api-proposal-normalization`, `api-idempotency`, `api-tenant-isolation` |
| Read                                         | `GET /v1/actions/:id`, `GET /v1/actions/:id/receipt`                                                            | agent (own actions) / human (org)                                                   | `routes/actions-read.ts`, `receipt-json.ts`                                                      | `approval-receipt`, `erased-receipt-api`                                |
| Decide                                       | `POST /v1/approvals/:action_id/decision`, `POST /v1/actions/:id/resolution`; `POST /v1/actions/:id/cancel`      | decision, resolution: human; cancel: human, or agent (`actions:write`, own actions) | `routes/actions.ts`, `routes/resolution.ts`                                                      | `api-approval-binding`, `api-cancel-race`                               |
| Delegated execution                          | `POST /v1/actions/:id/execution-token`, `POST /v1/actions/:id/result`                                           | agent + `lrx1.` token                                                               | `routes/execution-token.ts`, `routes/execution-result.ts`, `routes/delegated.ts`                 | `execution-token-rotation`, `delegated-edge`, `delegated-after-merge`   |
| Policy, kill switch                          | `GET /v1/policy`, `POST /v1/policy/versions`, `POST /v1/policy/preview`, `GET`/`POST /v1/kill-switch`           | GETs: any key with `actions:read`, agent included; POSTs: human                     | `routes/policy*.ts`, `routes/kill-switch.ts`                                                     | `anomaly-kill-switch`                                                   |
| Budget, usage, report, anomaly               | `GET /v1/budget`, `GET /v1/usage`, `GET /v1/report`, `GET /v1/anomaly/alerts`, `GET`/`PUT /v1/anomaly/settings` | GETs: agent / human (`actions:read`); `PUT /v1/anomaly/settings`: human             | `routes/budget.ts`, `usage.ts`, `report.ts`, `anomaly.ts`                                        | `period-budget`, `monthly-report`                                       |
| Wallet limits (x402)                         | `GET`/`PUT /v1/wallets/limits`                                                                                  | human                                                                               | `routes/wallets.ts`, `packages/x402-payment/**`                                                  | `x402-wallet`, `x402-payment`                                           |
| Connectors                                   | `GET`/`POST /v1/connectors/accounts`, `DELETE …/:id`                                                            | human                                                                               | `routes/connectors.ts`, `packages/connectors*/**`                                                | `connector-accounts`                                                    |
| Chat linking                                 | `POST /v1/chat/links`, `GET /v1/chat/identities`, `POST …/:id/confirm`, `DELETE …/:id`                          | human                                                                               | `routes/chat.ts`, `routes/chat-code.ts`                                                          | `telegram-lifecycle`, `notify`                                          |
| Public receipt (**planned, not yet routed**) | `GET /public/receipts/{public_id}`, `POST /v1/actions/:id/publication`                                          | none (read) / human (publish)                                                       | `openapi-v1.ts` (status `planned`); the `/public/*` middleware and the web rewrite already exist | none yet                                                                |
| Notifications                                | `GET`/`PUT /v1/notifications/settings`, `POST /v1/notifications/email-checks[/confirm]`                         | human                                                                               | `routes/notification-settings.ts`, `routes/email-checks.ts`                                      | `notify`                                                                |

### 1.2 Webhooks and internal routes

- **Telegram webhook, `POST /internal/chat/telegram`** (`routes/telegram-webhook.ts`)
  - Authenticated by `X-Telegram-Bot-Api-Secret-Token`, compared in constant time.
  - Replayed updates and concurrent button presses must give one decision.
  - A prompt button is rechecked against the current settings, link state and ceiling currency (ADR-013).
  - Tests: `telegram-lifecycle`, `notify`.
- **E2E outbox, `GET /internal/e2e/outbox` and `GET /internal/e2e/client-address`** (`auth/e2e-*.ts`)
  - Exists only with the `outbox` email provider in development or staging; `loadAuthConfig` decides.
  - A wrong secret answers as an unknown path.
  - Audit point: prove these routes cannot be mounted with `LEVYRAIL_ENV=production`.

### 1.3 Other entry points

- **Web front door** (`levyrail-web`, a static Vite SPA with no server code)
  - `render.yaml` rewrites `/v1/*` and `/public/*` to the API and sets the CSP headers.
  - A request through the web site has one more proxy hop than a direct API request, which is the background of question 9.

- **MCP server** (`packages/mcp-server`, HTTP transport in `http.ts`)
  - Stateless. Forwards `Bearer lr_…` to the API and never echoes the key.
  - Checks `Origin` against `LEVYRAIL_MCP_ALLOWED_ORIGINS`.
  - Has its own IP rate limit (`rate-limit.ts`). The test matrix notes that IP ceilings are shared.
  - Tests: `mcp-http`, `mcp-rate-limit`.
- **x402**
  - `packages/x402-middleware` runs in the customer's server and signs the events it reports (`sign.ts`).
  - `packages/x402-payment` holds the asset list and atomic amounts.
  - The wallet limits and payment holds live in the DB (ADR-009, ADR-009a).
  - The test matrix (8/12) says the production proposal registry and the HTTP payment result wiring still need evidence before x402 is enabled.
- **Outbound calls** (SSRF surface)
  - The verifier's `http_check` and the `public_url` check use `packages/bounded-http`: every hop's address is checked, no credentials, size and redirect caps.
  - Connector and OAuth token exchanges use `packages/oauth-core`.
  - Model calls go through `packages/model-gateway`.
  - The WordPress adapter is `packages/cms-wordpress`.
- **Email**
  - The magic link and email checks go through `auth/email-sender.ts` and `auth/resend-sender.ts`.
  - Audit points: the link's token is single-use and bound to the address, and the per-IP and per-address ceilings hold.
- **Database (RLS)**
  - Login roles are created by the migrate job (`apps/migrate`) as NOINHERIT (`apps/migrate/src/main.ts:55`). They take one of three roles with `SET ROLE`:
    - `levyrail_app`;
    - `levyrail_auth` (ADR-005a);
    - for the worker, `levyrail_worker` (ADR-015, `0107_worker_role.sql`; login `levyrail_worker_runtime`).
  - The worker refuses to start unless its connection runs as `levyrail_worker` (`apps/worker/src/role-guard.ts`, #1268). In development its pool sets the role itself and refuses a `DATABASE_URL` with its own `options` (#1283). The API refuses to start on a login that is or can become `levyrail_worker` (#1269).
  - RLS on every tenant table; migrations are in `packages/db/drizzle/` (0000–0111 on 13/12).
  - Tests: `rls-catalog`, `rls-write-catalog`, `tenant-isolation`.
- **Worker** (`apps/worker`)
  - Claims jobs, dispatches executions, runs verification and housekeeping, and sends chat deliveries.
  - It acts on stored state only, so the audit reads it for rules 3, 5 and 6, not as an entry point.
  - WordPress credentials (#1234):
    - The worker first reads the site's sealed row in `cms_site_secrets` (0104, ADR-006 §2.2), through `cms_site_secret_for` (SECURITY DEFINER, filtered on the current org).
    - `LEVYRAIL_CRED_<ref>` is used only in development and only when the site has no row (#1272, `apps/worker/src/credentials.ts`).
    - A row that does not open fails the job (`credential_unopenable`) and never falls back to env.
    - Deleting a site's row leaves the site without a credential outside development.
    - Rows are written only by the owner, with the operator script `packages/db/src/ops/seal-cms-site.ts` (#1284: stdin only, read back in the same transaction).
  - VAT information (`vat.info`, ADR-012 §2.4, #1270): VIES is asked through `packages/bounded-http` (`boundedPostJson`, #1275), never resent inside the client.

## 2. Invariants that must hold

Each one is a CLAUDE.md hard rule. The audit tries to break it and reports a failing test when it can.

1. **Money.** No amount is a JS `number`. Amounts are `bigint` micro-units or decimal strings at the edge, with rounding only in `packages/money` (rule 1).
2. **Tenant scope comes from the credential.** No org, client or agent id is read from a body or query. A foreign object answers with the generic 404, byte for byte. RLS is on every table, with a same-tenant check on parent references (rules 2 and 16).
3. **Append-only events.** A state change, its event and its job or outbox row commit in one transaction (rule 3).
4. **Approval binding.** An approval is bound to the snapshot hash. A change before dispatch makes it INVALIDATED. This applies on every channel: dashboard, Telegram, API (rule 4, ADR-013).
5. **No blind resend.** A mutating external call with an unknown outcome is never sent again automatically. The attempt is recorded before the call, and recovery is a read-only reconciliation or UNKNOWN (rule 5).
6. **Verification is independent.** VERIFIED needs stored evidence from a read of the declared target; missing evidence gives UNKNOWN (rule 6, LEV-013 §5).
7. **Cost values.** Estimated, reserved, metered and reconciled cost are separate values. A pending cost is never shown as 0. Usage is recorded once per provider request id (rule 7).
8. **Secrets.** Secrets are reached only through `credential_ref`, sealed with AAD and decrypted on the server. No secret appears in logs, errors or receipts (rule 10).
9. **Default deny.** A missing policy, an unreadable policy or the kill switch gives DENY. An ALLOW always names a rule (ADR-008).
10. **Tokens.** An execution token is issued once per action and replays idempotently. A token of tenant A is useless with tenant B's key. A wallet-limit change after approval is rechecked at token issue (ADR-007, ADR-009a).
11. **Roles (ADR-017, migrations 0110 and 0111).** An approval needs `owner`, `admin` or `approver` of the action's own org. A policy version, a person's kill switch, a wallet-limit change, a manual exit from UNKNOWN and a person's cost settlement need `owner` or `admin` of the row's org. A `viewer` is refused both. The database checks the role with the user row `FOR SHARE`, so a demotion and the write serialize. The erasure gate is taken first, except for the kill switch, which an erasure must never hold up. The parent-org exception (an agency user acting in its client) is closed. To attack: a route that writes one of these tables through a path the triggers miss, or a role read outside the transaction. (C1, #278 7677342135.)

## 3. Core files to read first

The order is by risk.

1. `packages/db/drizzle/*.sql`: RLS policies, `SECURITY DEFINER` functions and their `search_path`, and grants to the runtime roles. Then `packages/db/src/**`: `withOrg` and the tenant functions.
2. Credential and session handling:
   - `apps/api/src/auth.ts`, `apps/api/src/role-guard.ts`;
   - `apps/api/src/auth/session*.ts`, `apps/api/src/auth/api-keys.ts`;
   - `apps/api/src/auth/oauth-login.ts`, `packages/oauth-core/src/**`.
3. Approval and dispatch:
   - `apps/api/src/routes/actions.ts`;
   - `apps/api/src/routes/execution-token.ts`, `apps/api/src/routes/execution-result.ts`;
   - `packages/actions-core/**`.
4. `apps/api/src/routes/telegram-webhook.ts` and `routes/chat*.ts`, plus `packages/notify/**`.
5. The worker and outbound calls:
   - `apps/worker/src/**`: dispatch, recovery, the verifier;
   - `packages/bounded-http/src/**`, `packages/cms-wordpress/**`;
   - `apps/worker/src/credentials.ts`, `apps/worker/src/role-guard.ts`, `packages/db/src/actions/connector-seal.ts` (AES-GCM, AAD = org, site, host, key id).
6. Money and budget:
   - `packages/money/**`, `packages/x402-payment/**`;
   - `apps/api/src/routes/budget.ts`, `apps/api/src/routes/wallets.ts`;
   - the ledger SQL (ADR-004a, `0060_wallet_limits.sql`).
7. `packages/mcp-server/src/http.ts` and `packages/mcp-server/src/rate-limit.ts`.
8. `apps/api/src/auth/e2e-*.ts` and `loadAuthConfig` in `apps/api/src/auth/config.ts`: the production gating.
9. Roles and onboarding:
   - `packages/db/drizzle/0110_approver_role_same_org.sql` and `0111_admin_role_checks.sql`;
   - `packages/db/src/onboarding.ts`: one statement, and every subquery is filtered on `app_current_org_id()`, because RLS also shows an agency its clients.

## 4. Open questions for the audit

1. **PG17-only settings.** The migrate job sets `transaction_timeout`, which exists only on PostgreSQL 17. Staging runs 17. Does any path depend on a PG17 behaviour that the PG16 used in some local runs hides?
2. **Serialization retries.** Under REPEATABLE READ, which writes can raise `40001`, and does every caller retry or fail closed? (This came from the #964 review as a nit.)
3. **MCP IP ceilings.** The MCP server's IP ceilings are shared across tenants (test matrix 8/12). Is that a cross-tenant denial-of-service path?
4. **Revocation after a chat button was sent.** F2 §4.3 has no per-person approval role (every user of the org may decide), so there is no role to downgrade (C4 on #995). At press time a press must decide nothing and write no decision when the chat identity is revoked, its user is no longer a user of that org (erased, or another org), or the org is locked; `begin_chat_press` (0077) refuses these three. A stale snapshot is refused one step later, by the decision (`snapshot_mismatch`, `packages/db/src/chat/prompts.ts`). Is each of the four cases tested in two orgs?
5. **x402 enablement.** What evidence does x402 need before it is enabled: the proposal registry and the HTTP payment result wiring (test matrix 8/12)?
6. **Erased receipts.** What does the authorized HTTP projection of an erased receipt show (outside the LEV-010 run)?
7. **CSP hardening.** `apps/web` allows `unsafe-inline` styles and `img-src https:`. Is there an HTML or CSS injection path that turns this into a data leak? (This came from the #967 review.)
8. **Receipt `object_id`.** The receipt formatter accepts a plain SHA as `object_id`, and percent-encoding of ids is an open nit from #959. Can a crafted `object_id` mislead a reader of the printed receipt?
9. **Auth limits.** Do the per-IP ceilings on magic link, verify and sign-up hold behind the proxy (`LEVYRAIL_TRUSTED_PROXY_HOPS=2` on staging), and can the client address be spoofed with `X-Forwarded-For`? See `docs/lev-005/runbook-staging.md`, check W: a `0` setting weakens the IP limit, and the web and direct paths have different hop counts.
10. **Sealed site credentials across orgs.** Two orgs can manage the same WordPress host, and the AAD of a sealed site credential is org, site, `new URL(base_url).host` and key id. Can a row sealed for one org's site be opened for another org's site on the same host, or moved there? The org and site ids should separate them; `cms-site-secrets.pg.test.ts` covers two orgs and two sites, but check that the same-host case is among them. (C1, #278 7621419344.) Status 13/12: the existing test copies a row only to another host. C1 wrote the same-host case. Leaving the org or the site out of the AAD turns it red; the host in the AAD is defence in depth, because a site's host never changes. **Answered 13/12:** the test merged in #1347 (`packages/db/test/cms-site-secrets-same-host.pg.test.ts`, C4 gate 9ff9ef93). The audit still has to confirm that the worker refuses a row whose org or site is not the job's (`apps/worker/src/credentials.ts`), which the test relies on.
11. **Write-capable credentials held read-only by the adapter.** Mailchimp, QuickBooks and Google `drive.file` issue no read-only credential, so Levyrail holds a credential that can write. The founder accepted read-only enforced in Levyrail's adapter (decision relayed by the coordinator, #278 7626503868): a fixed allowlist of read endpoints (method and path), anything else refused before it is sent, and a CI test that goes red on any `POST`/`PUT`/`PATCH`/`DELETE` or unlisted endpoint. C4 gates each such adapter as core. Can any path (redirect, pagination URL taken from a response, a base URL from configuration, a retry wrapper) send a request that bypasses the allowlist? Does the connector screen tell the customer that the credential is broader than what Levyrail uses? Mailchimp's connect route (spec §6.6g) makes one `GET /3.0/?fields=account_id` on `<data center>.api.mailchimp.com` (the data center from the key's suffix only, no redirect) and no other call; `apps/api/test/mailchimp-connect-allowlist.test.ts` and `apps/api/test/mailchimp-connect.pg.test.ts` pin it, and `docs/runbook/mailchimp-connect.md` records the one real connect before the switch goes on.
12. **A personless "owner" can approve.** ADR-017 gives `users.role` the default `owner`, and the runtime role keeps `INSERT` on `users`. A row it inserts has no person (0027), so it cannot sign in or count as an active owner. ADR-017's approvals trigger still accepts it as an approver; ADR-017 §2.1 and §2.6 accept this as the same trust as naming an existing owner, inside one org, and §3 item 5 defers `app.user_id` to this audit. ADR-017a §2.1 (proposed in #1298) would close it by requiring an active member (`person_id IS NOT NULL`) in every role check, but the shared fixture `tenant()` (`packages/db/test/action-fixtures.ts:36`) inserts its approver with no `person_id` (C4 on #1298, S2). ADR-017a §2.1 as proposed in #1298 chooses "not removed" (`removed_at IS NULL`) for the actor checks and "active member" only for owners, landing and switching, so the gap stays open for personless rows. Check that no role check was relaxed further for fixtures. Should the audit also require the acting user to be set in the database session (`app.user_id`, from the credential), with every actor column checked against it?
13. **Cost under load.** The reserve step scans the budget's whole history under the budget lock: about 4 ms per 1 000 earlier reservations, 405 ms at 100 000 (#745 item 4, #278 7675116109). It is not a beta blocker. The fix is ADR-004c (#1342): a running total per budget and UTC month, written in the same transaction as each entry, with the old scan kept as the oracle and a drift check in tests/critical. Can one org slow another org's reserves? The lock is per budget, so it should not; confirm it, and check whether the drift check is empty on the audit SHA.
14. **WooCommerce connect: a key handed over by an unauthenticated callback.** The store's server posts the key to a route with no session (`POST /v1/connectors/woocommerce/callback`, spec `docs/connectors/woocommerce.md` §5). The only credential is the single-use state, held hashed and matched to the browser by the `__Host-levyrail_oauth` cookie at the return. Can a state be guessed, replayed, or matched to another org's flow; can the callback or the return reach a host other than the flow's store (one address resolved once, no redirect, own and private hosts refused); can a key that can write be stored (the refused-write probe `DELETE …/products/0`, ADR-011c §2 item 5); and is the pending key ever readable by the tenant role (migration 0143: no table privilege, only `SECURITY DEFINER` functions)? The sealed copy is removed at every failure; one that was never returned for is deleted by the next connect start or the hourly housekeeping (so it can sit up to about an hour, unusable after ten minutes), and the key stays in the store (`docs/runbook/woocommerce.md` §8). Tests: `apps/api/test/woocommerce-connect-db.pg.test.ts` (two orgs on real PostgreSQL), `packages/db/test/woocommerce-connect.pg.test.ts`.

## 4a. Pre-audit of 9/12 (C4, read-only)

On `main` at `3575c90e` and `763da3e4`. All seven surfaces of §1 were read. The findings are on issue #771. Nothing blocks except #845 item 2, which blocks #1013. The audit starts from them, not from zero:

- [Round 1: x402/wallets/RLS, Telegram/Slack webhooks, auth/OAuth/sessions](https://github.com/mduchp2103-web/levyrail/issues/771#issuecomment-7551128465), with a [correction](https://github.com/mduchp2103-web/levyrail/issues/771#issuecomment-7551261281).
- [Round 2: MCP and public routes, outbox and worker calls](https://github.com/mduchp2103-web/levyrail/issues/771#issuecomment-7551344673). This answers question 3 of §4: on Render the MCP limits count the proxy, so yes, while `LEVYRAIL_MCP_TRUSTED_PROXY_HOPS` is unset.
- Red tests, waiting for their fix PRs (rule 9: taken unchanged):
  - `claude/c4-adv-judges-nan` (#1053);
  - `claude/c4-adv-auth-audit`;
  - `claude/c4-adv-x402-audit`.

## 5. Links

- [Codex test matrix and runtime follow-ups](../lev-001/test-matrix.md)
- `tests/adversarial/` (Codex) and `tests/critical/` (C4): every finding of the audit becomes a test there that is red before the fix and green after.
- [Escapes](../escapes.md): bugs found after merge.
- [Review checklist](../review-checklist.md), [API spec v1](../api-spec-v1.md), [ADRs](../adr/).
