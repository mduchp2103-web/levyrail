# ADR-001 — Action control on the existing repository

- Status: **Accepted** (founder decisions of 2026-11-24 in §12; Codex findings after merge go to ADR-001a)
- Date: 2026-11-24
- Ticket: LEV-001 · F-IDs: F01–F08
- Sources: docs/LEVYRAIL_FINAL_VI.md (the blueprint, "§" below), docs/lev-001/inventory.md
  ("inventory" below)

This ADR maps the blueprint contracts onto the code at `main` = `a6ede02`. It is a design, not a
migration: tables below are sketches for LEV-002…LEV-004, where each gets its own migration and
tests. Acceptance tests are the rows of the §7 matrix, quoted by their first words.

## 1. Stack

- **Context.** The repo already has pnpm workspaces, TypeScript strict, Hono (`apps/api`),
  Drizzle + SQL migrations (`packages/db/drizzle`), PostgreSQL 17 in CI, PGlite for fast unit
  tests, Vitest, ESLint/Prettier and a required CI check (inventory §1).
- **Decision.** Keep all of it. New code goes into new packages/modules inside this workspace; the
  real-Postgres test group (`*.pg.test.ts`) is used for every concurrency, RLS and transaction test.
- **Rejected.** A new Python/FastAPI repo (§1): it would rebuild tenancy, idempotency, outbox and
  CI that already exist and are tested.
- **Consequences.** Tax packages stay until LEV-005; new modules must not import them.
- **F-IDs / acceptance.** F08. "Luồng chính trên WordPress demo" runs on this stack.

## 2. Tenant model (F05)

- **Context.** `app_org_visible(target)` lets an org see itself and its direct children
  (`0002_tenancy_append_only.sql` lines 17–24). Re-checked: a child sees only itself, not its
  parent or siblings; one level only. Every tenant table has RLS through it; parent references are
  checked by `SECURITY DEFINER` triggers (`reject_cross_org`, `org_of()`).
- **Options.**
  - **A — agency = parent org, client = child org.** Reuses `organizations.parent_org_id`,
    `app_org_visible`, RLS policies, `withOrg` and the same-org triggers unchanged.
  - **B — one org per agency plus a `client_id` column on every new table** with its own policy.
- **Decision: A.** Every new table carries `org_id` = the **client** org. The agency (parent) sees
  its clients through the existing function; a client never sees the agency or another client.
- **Rejected: B.** It duplicates the tenancy mechanism, needs a second policy on every table and a
  second set of same-tenant checks, and is easy to get wrong in one table.
- **Scope from the credential.** An API key (LEV-002 migration) carries `org_id` (client org),
  either `agent_id` (agent keys) or `user_id` (human keys) — exactly one of the two, or both null
  for the existing tax keys — and scopes. The API sets `app.org_id` from the key via `withOrg`;
  request bodies may name a site/post only as targets, which are checked to belong to that org
  (§5.1).
- **People (F06).** LEV-002 adds a minimal `users` table (`id`, `org_id`, `display_name`,
  `created_at`, `disabled_at`) and human API keys (`user_id` set, `agent_id` null, scope
  `approvals:decide`). Every approval row references a real `users` row; that user id is the
  approver identity in the ledger. Dashboard login (sessions on top of `users`) is LEV-005.
- **Same-tenant references.** Use the existing trigger pattern (`org_of()` + `reject_cross_org`)
  for every parent reference, because the existing schema uses single-column UUID keys. Where a
  child and parent both have `(org_id, id)` unique, a multi-column FK `(org_id, parent_id) →
parent(org_id, id)` is allowed instead; both are equivalent per §5.1.
- **Agents.** Create a new table `action_agents (id, org_id, name, created_at, disabled_at)`. The
  existing `agents` table is tax-era (`owner_party_id` → `parties`, a buyer's agent) and has a
  different meaning; it stays untouched and is archived with the tax schema.
- **Acceptance.** "Tenant A có ID tài nguyên của tenant B" — two-tenant fixtures on API reads and
  in the worker, for actions, approvals, receipts and evidence.

## 3. State (F01)

Four axes (§4.1):

| Axis                   | Stored on                                                  | Values                                                                               |
| ---------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `authorization_status` | `actions`                                                  | `PENDING`, `AUTHORIZED`, `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED`, `INVALIDATED` |
| `execution_status`     | `actions`                                                  | `NOT_STARTED`, `QUEUED`, `DISPATCHING`, `SUCCEEDED`, `FAILED`, `UNKNOWN`             |
| `verification_status`  | `actions`                                                  | `NOT_CHECKED`, `VERIFIED`, `FAILED`, `UNKNOWN`                                       |
| `cost_status`          | `model_operations` and `cost_reservations` (per operation) | `NOT_APPLICABLE`, `RESERVED`, `PENDING`, `METERED`, `RECONCILED`, `RELEASED`         |

The current values are columns for fast reads; the truth is the append-only `action_events` log
(one row per transition, with `seq`, actor, source, reason). The column update and the event row
are written in one transaction (§5).

**Allowed transitions** (enforced by a trigger on `action_events`, same pattern as
`quote_events` in `0008_quotes.sql`, which checks transitions under a row lock):

- Authorization: `PENDING → AUTHORIZED | DENIED | REJECTED | EXPIRED | CANCELLED`;
  `AUTHORIZED → INVALIDATED | CANCELLED | EXPIRED` (only while execution is `NOT_STARTED` or
  `QUEUED`). `DENIED`, `REJECTED`, `EXPIRED`, `CANCELLED`, `INVALIDATED` are final.
- Execution: `NOT_STARTED → QUEUED` (approve); `QUEUED → NOT_STARTED` (blocked before dispatch,
  with reason); `QUEUED → DISPATCHING` (attempt claimed); `DISPATCHING → SUCCEEDED | FAILED |
UNKNOWN`; `UNKNOWN → SUCCEEDED | FAILED` only through read-only reconciliation; `FAILED →
QUEUED` only through a recorded operator decision (§4.2).
- Verification: `NOT_CHECKED → VERIFIED | FAILED | UNKNOWN`; any → any again by a new verifier
  run (append-only, retries only read).
- Cost: `RESERVED → PENDING → METERED → RECONCILED`; `RESERVED → RELEASED` (exactly once);
  `PENDING` stays while the provider outcome is unknown.
- Cancel is accepted only before the attempt claim (`execution_status` not yet `DISPATCHING`).

**`closed_at`** is set once, when execution reaches `SUCCEEDED` or `FAILED`, or when the action
ends before dispatch (authorization final and execution `NOT_STARTED`). It is never set while
execution is `UNKNOWN`. After `closed_at`, only verification and cost-reconciliation events are
appended; each has its own `occurred_at` and `source`.

- **Rejected.** One combined status column (cannot express "published, not verified, cost
  pending" — the F01 evidence case).
- **Acceptance.** "Publication response thành công, verifier thấy trang lỗi" (axes independent),
  "Approval hết hạn khi còn giữ chỗ".

## 4. Data model (sketch, not a migration)

All tables: `id uuid` (contracts `uuidv7`), `org_id` (client org), RLS via `app_org_visible`,
same-tenant trigger on every parent reference, `recorded_at`. **A** = append-only
(`reject_append_only_change` triggers, app role has SELECT/INSERT only).

| Table                  | Main columns                                                                                                                                                                                                    | Uniques / invariants                                                                                                                                                                                                              | A                                                    |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `cms_sites`            | `base_url`, `kind='wordpress'`, `credential_ref` (name of a server secret, never the secret)                                                                                                                    | `(org_id, base_url)`                                                                                                                                                                                                              |                                                      |
| `cms_drafts`           | `site_id`, `post_id` (WordPress id), `assigned_workflow_id` null, `assigned_at`                                                                                                                                 | `(site_id, post_id)`; one assignment per draft (assign = update from null, once)                                                                                                                                                  |                                                      |
| `workflows`            | `agent_id`, `idempotency_key`, `fingerprint`, `draft_id`, `status`                                                                                                                                              | `(org_id, agent_id, idempotency_key)`; `draft_id` unique                                                                                                                                                                          |                                                      |
| `model_operations`     | `workflow_id`, `kind='generate'`, `provider`, `model`, `price_version`, `max_input_tokens`, `max_output_tokens`, `cost_cap_micros`, `provider_request_id`, `cost_status`, output title/body                     | `(provider, provider_request_id)` when not null; `(workflow_id, kind)`                                                                                                                                                            |                                                      |
| `actions`              | `workflow_id`, `type='cms.publish_post'`, `agent_id`, `idempotency_key`, `fingerprint`, `site_id`, `post_id`, `draft_version`, `snapshot_hash`, `snapshot_schema`, `expires_at`, the 3 status axes, `closed_at` | `(org_id, agent_id, idempotency_key)`; one active publish per `(site_id, post_id)` (partial unique where `closed_at is null`)                                                                                                     |                                                      |
| `action_snapshots`     | `action_id`, `schema_version`, canonical JSON, `hash`                                                                                                                                                           | `action_id` unique; immutable                                                                                                                                                                                                     | A                                                    |
| `approvals`            | `action_id`, `decision` (`approve`/`reject`), `approver_user_id` (→ `users`, required), `snapshot_hash`, `decided_at`                                                                                           | `action_id` unique (one decision per action)                                                                                                                                                                                      | A                                                    |
| `action_events`        | `action_id`, `seq`, `axis`, `from`, `to`, `actor`, `source`, `reason`, `data`                                                                                                                                   | `(action_id, seq)`                                                                                                                                                                                                                | A                                                    |
| `jobs`                 | `kind` (`dispatch`, `reconcile`, `verify`), `action_id`, `status`, `run_after`, `lease_until`, `attempt`                                                                                                        | `(action_id, kind)` while open                                                                                                                                                                                                    |                                                      |
| `publish_attempts`     | `action_id`, `attempt_no` (1, 2, …), `site_id`, `post_id`, `snapshot_hash`, `started_at`, `outcome` (`succeeded`/`failed`/`unknown`, null while open), `http_status`, `error_class`                             | `(action_id, attempt_no)`; at most one open attempt per action and per `(site_id, post_id)` (partial uniques where `outcome is null`); a new attempt only after the previous one is `failed` and an operator decision is recorded | A (outcome written as a follow-up event row, see §6) |
| `verification_results` | `action_id`, `check` (`rest_readback`, `public_url`), `result`, `evidence` (status, hashes, URL, fetched_at)                                                                                                    | none (every run kept)                                                                                                                                                                                                             | A                                                    |
| `budgets`              | `scope` (client), `currency`, `limit_micros`, `period`                                                                                                                                                          | `(org_id, currency, period)`                                                                                                                                                                                                      |                                                      |
| `cost_reservations`    | `budget_id`, `operation_id`/`action_id`, `amount_micros`, `status`, `expires_at`, `released_at`                                                                                                                 | one reservation per operation; release once (`released_at` set once)                                                                                                                                                              |                                                      |
| `usage_records`        | `operation_id`, `provider_request_id`, `input_tokens`, `output_tokens`, `raw`                                                                                                                                   | `(provider, provider_request_id)`                                                                                                                                                                                                 | A                                                    |
| `cost_entries`         | `operation_id`, `kind` (`metered`, `reconciled`, `adjustment`, `overage`), `amount_micros`, `price_version`, `source`                                                                                           | `(operation_id, kind, source_ref)`                                                                                                                                                                                                | A                                                    |

Mutable rows (`actions` status columns, `jobs`, `cms_drafts.assigned_*`,
`cost_reservations.status`) change only together with an event row in the same transaction.

## 5. Transactions and idempotency (F05)

- **One transaction** for: status column change + `action_events` row + `jobs` row (and, for
  external notifications, `enqueueEvent` into the existing outbox). Tests: "Rollback sau chuyển
  trạng thái giữa giao dịch" leaves no state, event, job or outbox row alone.
- **Idempotency on the resource itself.** `workflows` and `actions` carry
  `(org_id, agent_id, idempotency_key)` unique and a `fingerprint`, inserted in the same
  transaction as the resource. This replaces the two-transaction `beginIdempotent` /
  `completeIdempotent` flow (inventory gap 2) for these routes; the existing `idempotency_keys`
  table stays for the tax routes until LEV-005.
- **Fingerprint** = `jcsSha256` over the stable input only: for a workflow, `{site_id,
instructions, model operation params}`; for an action, `{type, workflow_id, site_id, post_id,
title, content}` after NFC/LF normalisation. Server-generated ids, `expires_at` and timestamps
  are excluded (§5.1).
- **Outcome.** Same key + same fingerprint → `200` with the existing resource (replay, no new
  model call: "Hai request mở cùng một workflow"). Same key + other fingerprint → `409`
  (`idempotency_key_mismatch` Problem, existing code in `packages/contracts`).
- **Acceptance.** "Cùng idempotency key".

## 6. Job queue and recovery (F02)

- **Queue.** A `jobs` table and a `claim_jobs(limit, now, lease_seconds)` function in the style of
  `claim_due_deliveries`: `FOR UPDATE SKIP LOCKED`, `SECURITY DEFINER`, lease = `lease_until`.
- **Dispatch.** The worker, in one transaction, re-checks scope, approval, expiry, snapshot hash
  and draft version, then inserts the `publish_attempts` row and sets execution `DISPATCHING`
  **before** calling WordPress. At most one open attempt per action and per `(site_id, post_id)`
  makes a concurrent second dispatch impossible; `attempt_no` grows only through the recorded
  operator decision "FAILED → QUEUED" (§3), never after `UNKNOWN`.
- **No automatic resend.** The HTTP client used for writes has retries disabled. A dispatch job
  whose lease expires is **not** re-dispatched: the claim converts it into a `reconcile` job
  (read-only). This is the opposite of the outbox, where an expired lease re-sends (inventory
  gap 4).
- **Reconcile.** Reads the post by id (`GET /wp/v2/posts/<id>?context=edit`). If status is
  `publish` and the normalised title/content hash equals the snapshot → append
  `execution SUCCEEDED` (source `reconcile`) and queue `verify`. If it is still the untouched draft
  → `FAILED` with class `not_written` (re-dispatch only through an operator decision). Anything
  else, or no answer → stays `UNKNOWN` with "manual check needed" on the receipt.
- **When `UNKNOWN`.** On timeout, connection reset after the request was sent, a 5xx after the
  request body was sent, or a lost worker (lease expired while `DISPATCHING`).
- **Acceptance.** "CMS đã publish nhưng timeout hoặc worker khởi động lại" — the fixture's
  mutating publish counter stays at one.

## 7. Approval binding (F04)

- **Snapshot** = canonical JSON, schema `levyrail.cms_publish.v1`, hashed with `jcsSha256`
  (`packages/contracts/src/jcs.ts`). Fields (§5.1): `schema`, `action_type`, `org_id`,
  `client_id` (= `org_id`), `agent_id`, `site_id`, `post_id`, `draft_version` (WordPress
  `modified_gmt` of the draft read at proposal time), `title`, `content`, `expires_at`.
- **Normalisation.** Title and content: Unicode NFC, line endings LF, before hashing (§3); the
  same function is used on CMS read-back. A proposal whose title or content holds more
  than 64 combining marks in a row is refused (`400 validation_failed`). A text of more than
  10,000 UTF-16 units with such a run is hashed as it is, without NFC, so a page read back with
  one does not match what was approved (28/12/2026).
- **Checked twice:** when the approver decides (the decision stores the hash it saw; mismatch →
  refuse) and in the dispatch transaction (re-read the draft: `modified_gmt`, target and hash).
- **Mismatch** → authorization `INVALIDATED` with reason (`content_changed`, `target_changed`,
  `draft_changed`), no publish; a new proposal and approval are needed.
- **Acceptance.** "Payload, draft hoặc target đổi sau duyệt".

## 8. Verifier (F04)

- **REST read-back** by post id with the technical account: `status = publish`, normalised
  title/content hash equals the snapshot. Take `link` from this read, because WordPress changes the
  permalink when a draft is published.
- **Public check:** anonymous `GET link`. Host must be on the site's allowlist; at most 3
  redirects, each re-checked against the allowlist; 10 s timeout; refuse private, loopback and
  link-local IPs after DNS resolution; body cap 2 MB. Check for an identity marker (post id in
  the `body` class `postid-<id>` and the title).
- **Rules.** `VERIFIED` only if both checks pass and evidence is stored. `FAILED` if a check
  proves wrong post, wrong content or not published. `UNKNOWN` if a check could not be completed
  (timeout, blocked host, too little data). Every run is stored in `verification_results`;
  retries only read.
- **Acceptance.** "Publication response thành công, verifier thấy trang lỗi hoặc nội dung khác".

## 9. Cost (F03)

- **Unit.** Micro-units (1e-6) of one currency as `bigint` (`packages/money`).
- **Server cap.** `cost_cap_micros = ceil(max_input_tokens × input_price + max_output_tokens ×
output_price)` from the price table version in use, where the server sets `max_output_tokens`
  and measures the input before the call. Rounded up only here. No cap computable → refuse (hard
  cap, §5.2).
- **Atomic reservation.** One transaction: `SELECT … FROM budgets WHERE id = $1 FOR UPDATE`, then
  insert the reservation only if
  `sum(cost_entries in period) + sum(active reservations) + new ≤ limit_micros`. The row lock
  serialises concurrent reservations (same pattern as the `allocations` trigger in `0007`).
  "Hai request đồng thời tại ngưỡng budget" → at most one is granted.
- **Lifecycle.** `RESERVED` (before the model call; for a paid action, before waiting for
  approval) → `PENDING` (call sent) → `METERED` (usage recorded once per `provider_request_id`,
  cost computed "from provider usage") → `RECONCILED` (only with a billing source; the receipt
  states the level, e.g. per project/period). `RESERVED → RELEASED` on deny/reject/cancel/expire,
  exactly once (`released_at` set once, guarded by `WHERE released_at IS NULL`). If the call may
  have been charged, stay `PENDING` and keep the reservation.
- **Overage.** Actual > cap: record in full, add an `overage` cost entry, mark "over estimate" and
  block new charged calls for that budget until an operator clears it.
- **Display.** Pending is "đang chờ", never 0. Publish has no per-post fee: the receipt says
  "không tính phí theo lần đăng".
- **Acceptance.** "Hai request đồng thời tại ngưỡng budget", "Approval hết hạn khi còn giữ chỗ",
  "Usage đến muộn, trùng, hoặc phí cao hơn reservation".

## 10. API keys and scopes

LEV-002 migration (additive): widen `api_keys_scopes_known` with `workflows:write`,
`actions:write`, `actions:read`, `approvals:decide`, `receipts:read` (already present) and add
nullable `agent_id` (→ `action_agents`) and `user_id` (→ `users`), at most one of them set. Existing tax scopes and keys keep working until
LEV-005. Keys still bind to one org (the client org). `approvals:decide` is for human keys
(`user_id` set) and, from LEV-005, dashboard sessions; never for agent keys.

## 11. Archive (LEV-005, separate PR)

1. Remove tax routes from `apps/api` (`/v1/quotes*`, `/v1/connectors/*`) and their dependencies.
2. Remove CI steps `scenarios:check`, `knowledge:validate` and the COVERAGE check (CI change,
   founder approves).
3. `git mv` `connectors`, `core`, `fx`, `knowledge`, `quote-service`, `scenarios`, `taxid`,
   `x402-middleware` and the `knowledge/`, `scenarios/` data into `archive/`, outside the pnpm
   workspace.
4. Keep every migration and table as is; no destructive migration.

## 12. Founder decisions (2026-11-24)

| Question                                          | Decision                                                                                                                                            |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model provider                                    | **Anthropic API, one model.** Needed from LEV-004 (budget gate and metering).                                                                       |
| Where API, worker and Postgres run                | **Decided in LEV-005.** LEV-002 and LEV-003 run locally and in CI.                                                                                  |
| WordPress demo                                    | **Self-hosted WordPress in a container**, HTTPS, Application Password for a dedicated technical user. The founder prepares the site before LEV-003. |
| Removing the tax CI steps in LEV-005 (§11 step 2) | **Approved in advance.**                                                                                                                            |
| Target                                            | **Multi-tenant free beta; paid from 2027-10;** see docs/BETA_SCOPE.md.                                                                              |

## 13. Tickets

| Ticket  | Expected files                                                                                                                                                                           | Acceptance (§7)                                                                                                                             | Codex test files                                                                                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| LEV-002 | `packages/db/drizzle/0013_*` (agents, keys/scopes, sites, drafts, workflows, actions, snapshots, approvals, events, jobs), `packages/db/src/actions/*`, `apps/api/src/routes/actions.ts` | Payload/draft/target changed after approval; same idempotency key; tenant A with B's ids; rollback mid-transaction                          | `tests/adversarial/approval-binding.test.ts`, `tests/adversarial/tenant-isolation.test.ts`, `tests/adversarial/idempotency.test.ts` |
| LEV-003 | `packages/cms-wordpress/*` (adapter, normalisation), `packages/db/src/jobs/*`, `apps/worker/*`, verifier                                                                                 | CMS published but timeout / worker restart; publication OK but verifier sees error                                                          | `tests/adversarial/publish-timeout.test.ts` (fake CMS fixture), `tests/adversarial/verifier.test.ts`                                |
| LEV-004 | `packages/db/drizzle/00NN_budgets_*`, `packages/model-gateway/*`, cost lines on the receipt                                                                                              | Concurrent requests at budget limit; approval expired while reserved; usage late/duplicate/over reservation; two requests open one workflow | `tests/adversarial/budget-concurrency.test.ts`, `tests/adversarial/usage-reconcile.test.ts`                                         |
| LEV-005 | dashboard, public receipt, deploy config; archive PR (§11)                                                                                                                               | Main flow on the WordPress demo; §8 release conditions                                                                                      | `tests/adversarial/smoke.test.ts` (against staging)                                                                                 |
