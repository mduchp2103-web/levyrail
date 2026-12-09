# Debut F3b and F5: the database interfaces C1 posts on #278

Status: **draft for C1, C2 and the founder (C3, 9 Dec 2026).** Owner of this text: C3. It says what
C1 (packages/db, migrations, actions-core, worker) builds so that C1 can post the signatures on
#278. Part A is a per-client agency report. Part B is the database half of F5. No code before this
spec is agreed (hard rule 8). Every claim about the code names a file on `main`.

## A. A report per client of an agency

### A.1 What exists today

- **Route.** `GET /v1/report?month=YYYY-MM` (`apps/api/src/routes/report.ts`): session only, CSRF
  on a read too (`apps/api/src/routes/signed-in.ts`), query closed to `month`. It runs
  `withOrgSnapshot(deps.db, state.session.orgId, …)` (`packages/db/src/tenancy.ts`: one read-only
  REPEATABLE READ transaction with `app.org_id` set) and `readMonthlyReport(tx, { month, limit })`.
- **Read.** `readMonthlyReport` (`packages/db/src/actions/monthly-report.ts`) takes no org: it
  filters `actions.org_id = current_setting('app.org_id')`. It returns totals, cost per currency
  (bigint micros; pending is a count, never 0), x402 payments, the budget (current month only,
  when the org has exactly one budget, via `readBudget`), 500 rows and `more`.
- **Contract.** `ReportQuery = { month }.strict()` (`packages/contracts/src/api/report.ts`);
  api-spec §4.12. Branding: one row per org, the session's org (`packages/db/src/report-branding.ts`,
  migration 0079, api-spec §4.12a).
- **What a client is.** There is **no `clients` table and no `client_id` column**. ADR-001 §2,
  decision A: agency = parent org, client = child org; every tenant table has `org_id` = the client
  org; `app_org_visible()` (`packages/db/drizzle/0002_tenancy_append_only.sql`) lets an org see
  itself and its direct children; a child sees only itself. ADR-006 (its "tenant" row): "The API's
  `client_id` is the same value" as `org_id`.
- **What an account has.** Sign-up creates an account org (`platform`, no parent), **one** client
  org (`seller`, "Sample workspace") and one `users` row in the client org
  (`sign_in_with_magic_link`, `packages/db/drizzle/0072_oauth_identities.sql` l.151–316; earlier
  versions in 0035, 0043). No other function inserts into `organizations`. A session is bound to that user's org
  (`sessions.org_id`, `packages/db/src/schema.ts`; `ResolvedSession`, `packages/db/src/api/sessions.ts`).
  ADR-005 §2.2: "In the beta a person has exactly one `users` row (one client org)."
- **Budgets** are per client org: `budgets` unique on `(org_id, currency, period)`
  (`packages/db/src/schema.ts`, "One budget per client org").
- **Tenant rule of the API.** api-spec §1.4: org, client and agent come only from the credential,
  never from a body **or query**; a foreign or unknown id is the same generic `404 not_found`;
  "Agency (parent-org) keys see no client resource through these routes."

**Consequence.** Today's F3 report **is already a report of one client**: the session's org is a
client org. What is missing for an agency is (1) a second client in the same account and (2) a way
for one person to move between them. Without (1) there is nothing to choose from.

### A.2 Proposal: the client is chosen by switching the session

The person picks a client in the dashboard. The API checks the choice against the credential and
**replaces the session** with one bound to that client org. Every session route (report, budget,
approvals, branding, policy) then works for that client unchanged, and the tenant still comes from
the credential only (hard rule 2). api-spec §1.4 gains **one** exception, the switch route's body
(A.5 item 4): it names a client, but the server only accepts one the credential already allows.

- **Which clients a session may choose:** the `seller` orgs whose parent is the parent of the
  session's org (same account) **and** where the session's person has a `users` row. Nothing else.
  A person with a user in one client only sees that client. An API key never switches anything.
- **Switch:** one transaction: revoke the old session, insert a new one for the person's user in the
  chosen org, append an `auth_events` row `session_client_switched` (hard rule 3). The new session
  has a new id, so a new session tag (ADR-005 §9): other tabs see the change and reload.
- **Lock:** a switch is refused (`403 account_locked`) when the current **or** the target org is
  locked (`org_locked()`, `packages/db/drizzle/0042_account_lock.sql`). `lock_account()` locks every
  org of the account at that time, so adding a client is refused too while the account is locked.
- **Sign-in lands on** the oldest user of the person: `sign_in_with_magic_link` takes
  `ORDER BY u.created_at, u.id LIMIT 1` (0072 l.274–276), so the first client. Proposed: keep it;
  the dashboard offers the switch.
- **Erasure:** `erase_account` (`packages/db/drizzle/0068_erasure_account.sql`) erases every org
  where the person has a user, plus their children. With A.2 it erases all the person's clients.
  That is right while one person owns the account; once a second person can share a client
  (invitations, after the beta) it would erase that person's client too. The amendment states the
  scope; v1 keeps today's rule.
- **Not visible** is `404 not_found`, the generic body of §1.4, for another account's client, a
  client of the same account without a user of this person, and an id that does not exist (no
  `403`: a `403` would say the client exists).
- **Adding a client** (the prerequisite): a session creates a child org of its account, a user for
  the same person in it, a budget, the default policy and an agent, exactly as sign-up does in
  `sign_in_with_magic_link` (0072). It does **not** switch: the dashboard then calls the switch as
  a second request (A.5 items 2 and 3).
- **`GET /v1/report`:** no change. Same closed query, same answer, for the session's client.
- **Branding:** stays **per org** = per client org in v1 (the table is already per org). The agency
  types its name once per client. A fallback to the account org needs a SECURITY DEFINER read (a
  child cannot see its parent): open question A-Q3.
- **Totals and cost:** per client, exactly today's numbers. Amounts stay integer strings of micros;
  pending stays a count. The budget is that client's budget. No account-wide total in v1.

This changes auth and the meaning of a session, so it needs an **amendment of ADR-005 and
ADR-005a first** (C2 owns both; C1 and C3 sign off), before any code (hard rule 8). The amendment
decides: the switch and the §1.4 exception; the lock rule; where sign-in lands; the erasure scope;
the free limits per client or per account (A-Q2); the two new `levyrail_auth` functions (A.4).

### A.3 Alternative Q (only if A-Q1 is answered "yes")

`GET /v1/report?month=…&client_id=<uuid>`, without switching. `client_id` optional; absent = the
session's org (today). Present: one canonical lower-case uuid, once, else `400 validation_failed`;
not visible by the rule of A.2 → generic `404 not_found`. The check and the read happen in **one**
snapshot transaction. It changes §1.4 ("never from a query"), so it needs the same ADR. It covers
the report only: approvals and the budget of the other client stay out of reach, so the switch of
A.2 is still needed for an agency to work, which is why A.2 is proposed first.

### A.4 Interfaces C1 posts

```ts
// packages/db/src/api/clients.ts — SECURITY DEFINER functions. levyrail_app reads `users`
// only under RLS (0013 l.205: its own org), never a sibling org's users or any `sessions` row.
export interface SessionClient {
  readonly orgId: string;
  readonly name: string;
  readonly current: boolean;
}
export function listSessionClients(
  db: Db,
  s: { sessionId: string; secretHash: string },
): Promise<readonly SessionClient[] | "invalid_session" | "locked">; // ordered by name, id
// The two below create a credential or provision an org: auth pool only (levyrail_auth,
// DATABASE_URL_AUTH; ADR-005a §2 items 1–3). listSessionClients creates nothing: app pool,
// like resolve_session.
export function switchSessionClient(
  db: Db,
  s: {
    sessionId: string;
    secretHash: string;
    clientOrgId: string;
    newSecretHash: string;
    ipHmac: string;
  },
  // expiresAt: the old session's absolute expiry is inherited (only the idle timer restarts),
  // so a switch never extends a session's life (C2, #278 7556554955 item 1).
): Promise<
  | { kind: "switched"; sessionId: string; orgId: string; expiresAt: Date }
  | { kind: "not_found" }
  | { kind: "invalid_session" }
  | { kind: "locked" }
>;
export function addClientOrg(
  db: Db,
  s: {
    sessionId: string;
    secretHash: string;
    name: string; // the body's only field
    maxClients: number; // server config, like createdBy.maxLiveKeys (packages/db/src/api/keys.ts)
    budgetCurrency: string; // server config, as sign-up's p_budget_currency; never the body
    budgetLimitMicros: bigint; // server config (LEVYRAIL_FREE_BUDGET_MICROS); never the body
    idempotencyKey: string; // the header, 1–255 printable ASCII (#278 7559849483)
    fingerprint: string; // SHA-256 hex of the stable input (the name)
  },
): Promise<
  | { kind: "added"; orgId: string; name: string }
  | { kind: "replayed"; orgId: string; name: string } // 200, the body of the 201
  | { kind: "idempotency_conflict" } // 409 idempotency_key_mismatch
  | { kind: "limit_reached" }
  | { kind: "invalid_session" }
  | { kind: "locked" }
>;
// Unchanged: readMonthlyReport(tx, { month, limit }) under withOrgSnapshot(db, session.orgId).
// Only for alternative Q: withClientSnapshot<T>(db, { sessionId, secretHash, clientOrgId },
//   fn: (tx: Db) => Promise<T>): Promise<T | "not_found">  // check + read in one snapshot.
```

Migration (C1): the three SQL functions, `auth_events.kind` values `client_added` and
`session_client_switched`. No new table and no new index: `users_person_id_org_id_key`
`UNIQUE (person_id, org_id)` (0027) already serves a lookup by person. `switch_session_client` and
`add_client_org` are granted to `levyrail_auth` only; `AUTH_ROLE_FUNCTIONS`
(`packages/db/src/auth/auth-role-functions.ts`) and its sweep test
(`packages/db/test/auth-role-functions.pg.test.ts`, ADR-005a §6 item 3) gain them. The user row
with `person_id` is inserted inside the SECURITY DEFINER function, as `guard_users_person` (0027)
requires.
`name`: the checks of `display_name` in api-spec §4.12a (1–80 characters, one line, NFC).

### A.5 Contract and route changes

C3 writes the contract, the OpenAPI and the api-spec text; C2 implements the session routes
(`apps/api/src/auth/**`).

1. api-spec §6.3: `GET /v1/session` gains `clients: [{ id, name, current }]` (additive; the route
   is C2's), **or** a new `GET /v1/clients` (session). **Decided: the new route**, so the session
   body stays small (C2's CSRF answer, item 5, assumes it).
2. New `POST /v1/session/client { client_id }` (session, CSRF, closed body): `200` with the new
   session and its new `csrf_token`, the new cookie set in the same response (new secret, new
   CSRF token, the old session's absolute `expires_at`); `404 not_found`; `403 account_locked`;
   `409 session_changed` (ADR-005 §9 item 4, §12 item 5). The web client replaces its token; other
   tabs reload on the changed session tag.
3. New `POST /v1/clients { name }` (session, CSRF, `Idempotency-Key`): `201 { id, name }`;
   `409 client_limit_reached`; `409 idempotency_key_mismatch`; `409 session_changed` (ADR-005 §9
   item 4). It does not switch; the dashboard sends item 2 next. The
   `Idempotency-Key` is scoped to the **account** org and the route (ADR-005 §12 item 9), so the
   same key after a switch is still a replay; C1's `add_client_org` stores it in the transaction
   that adds the org (#278 7559849483), and the route keeps no idempotency row of its own: a replay answers `200` with the same body as the `201` and adds no second
   org. `client_added` is written in the same transaction as the org, user, budget, policy and
   agent (hard rule 3).
4. §1.4 gains one exception: "A session chooses its client only through
   `POST /v1/session/client`, among those its credential allows; no other route takes a tenant id."
   §4.12 and §4.12a: "the session's client" instead of "the org".
5. Every route of A.5: an agent key is `403 wrong_principal_kind`, a human key `403 session_required`
   (as on `/v1/report/branding`, api-spec §4.12a); `GET /v1/clients` is a read that lists tenants, so it needs the CSRF
   header too (like `/v1/report`; C2 adds the path to `CSRF_READ` and
   `apps/web/test/csrf-read-drift.test.ts`); switch and add use the existing per-session/IP rate
   limiter and share one bucket `clients:<person id>` of `LEVYRAIL_RL_CLIENTS_PER_HOUR` (default 30) per hour
   (ADR-005 §12 items 11 and 17). A foreign, a same-account-without-user and an unknown id get the same `404` body with
   no timing branch: the DB function does one lookup, not two.
6. Contracts in `packages/contracts/src/api/clients.ts`, OpenAPI and api-spec §6.3a, the problem
   code `client_limit_reached`: merged in #1106. Where this spec and ADR-005 §12 differ, the ADR wins.

### A.6 Tests written first

Two accounts A and B; each has two clients (A1, A2; B1, B2), each client two sites and actions in
the month. A's person has users in A1 and A2. A second person with a user in A1 only is an
**owner-role fixture**: there is no product path for it (invitations are after the beta, and
`guard_users_person` lets only provisioning set `person_id`).

- `listSessionClients`: A's session lists A1 and A2, never B1 or B2; the second person lists A1 only.
- Switch A → A2, then `GET /v1/report` counts only A2's actions and shows A2's budget; switching
  back shows A1's; totals of A1 plus A2 equal the receipts of both.
- Switch to B1, to A2 by the second person, and to a random uuid: the same `404` body, byte for
  byte; nothing written (session row, events counts unchanged).
- After a switch the old cookie is `401`; the new session has a different tag.
- An agent key cannot list, add or switch (`403 wrong_principal_kind`); a human key cannot either
  (`403 session_required`).
- The switched session keeps the old absolute expiry; its `csrf_token` differs from the old one and
  the old token is refused.
- `GET /v1/clients` without the CSRF header is refused.
- Lock: switching from a locked org, or to a locked org, is `403 account_locked` and writes
  nothing; adding a client to a locked account is refused.
- Sign-in after A2 was added lands in A1 (the oldest user).
- `erase_account` of A's person erases A1 and A2 and nothing of B.
- `addClientOrg` creates exactly what sign-up creates for a client org, all in the account, with
  the budget of the server's configuration; at `maxClients` it refuses one more and writes nothing.
- Branding saved in A1 is not shown in A2 (per org).

### A.7 Open questions: answered by C2 (#278 7556554955)

A-Q1 switch, A-Q2 (a) with `LEVYRAIL_FREE_MAX_CLIENTS` (default 3, read once at start-up, fail
closed on a bad value, optional so no `render.yaml` change), A-Q3 per client org, A-Q4 C2 writes the
ADR-005 amendment (C1 and C3 sign off on #278). The questions as asked:

- **A-Q1.** Switch (A.2) or `client_id` query (A.3)? **Default: switch.**
- **A-Q2.** How many clients, and do the free limits multiply? Every free limit is **per org**:
  the daily action quota (`org_daily_usage`, ADR-005 §2.10), `LEVYRAIL_FREE_MAX_KEYS` (§2.9), the
  budget `LEVYRAIL_FREE_BUDGET_MICROS` (one per client org), the preview's 120 per org per hour
  (`apps/api/src/routes/policy-preview.ts`). Each client multiplies them. Options: (a) accept it,
  bounded by the client limit; (b) count per account org (a change of `take_action_quota` and the
  key count). **Default: (a) with at most 3 clients per free account** (a new environment variable,
  like `LEVYRAIL_FREE_MAX_KEYS`); the ADR-005 amendment decides.
- **A-Q3.** Branding per client or one per agency with a fallback? **Default: per client org in v1**,
  fallback to the account after the debut.
- **A-Q4.** Who writes the ADR-005 amendment? **Default: C2**, C1 and C3 sign off on #278.

## B. F5 sandbox and replay: the database and worker half

### B.1 Replay (policy preview): already on `main`

Everything F5 §2 and §7 asked of C1 for the preview is implemented. C1 posts these signatures as
they are; nothing new is needed for the debut.

- **`policyInputFor`** exists in `packages/actions-core/src/policy-preview.ts`:
  `policyInputFor(subject: PolicySubject, now: Date): PolicyInput | null`, with
  `PolicySubject = { kind: "generic"; snapshot: unknown } | { kind: "managed_cms"; site_base_url: string }`.
  `evaluateStored(document, subject, now): PolicyResult` wraps it (`null` input → `DENY`
  `policy_unreadable`). **Both propose paths use it**: `packages/db/src/actions/propose.ts`
  (managed, `site_base_url: w.baseUrl`, `clock_timestamp()`) and
  `packages/db/src/actions/propose-generic.ts` (generic, the stored snapshot). The old `siteTarget`
  of `propose.ts` now lives in `policy-preview.ts`.
- **`previewPolicy(document, actions): PolicyPreview`** (same file): pure; rows, totals of pairs
  above 0, `require_approval_net`.
- **Snapshot read:** `readActionsForPreview(tx, { orgId, days: 7 | 30, limit }): Promise<PreviewAction[]>`
  (`packages/db/src/actions/policy-preview.ts`). Columns: `actions.id`, `type`, `created_at`,
  `policy_decision` (as `decision_then`), `target_kind`, `action_snapshots.content`,
  `cms_sites.base_url`. Window `created_at >= now() - days` (the transaction's start), newest
  first by `(created_at, id)`, explicit `org_id` filter plus RLS. Runs under `withOrgSnapshot`.
  The route asks `limit: 501` and sets `more` itself (`apps/api/src/routes/policy-preview.ts`).
  A missing snapshot or site gives a subject that is reported `unreadable`, never skipped.
- **Route and contract:** `POST /v1/policy/preview`, api-spec §4.5a (`implemented`),
  `packages/contracts/src/api/policy-preview.ts`; 120 previews per org per hour.
- **Tests:** `packages/actions-core/test/policy-preview.test.ts`, `apps/api/test/policy-preview.pg.test.ts`
  (two orgs, period edge, `422 invalid_policy`, key refused, 500 rows and `more`, per-org limit).
- **Known approximation, as F5 §2 says:** a managed action is judged against the site's base URL
  **as it is now**, and at `created_at`, not at the decision's `clock_timestamp()`.

### B.2 Sandbox: nothing on `main` yet

`grep -ri sandbox` finds no column, migration, contract field or route; ADR-005 §10 item 4 says a
trial key "is not a sandbox key". Founder order (F5 §8, decision 3): the preview first; the
sandbox may move to after the debut. The receipt's `sandbox` field changes a receipt's meaning, so
**an ADR comes first** (hard rule 8; proposed: ADR-014, C1 writes it as owner of the receipt's
execution meaning, C3 the contract). Proposal for that ADR:

1. **Columns (one migration, C1):** `api_keys.sandbox boolean NOT NULL DEFAULT false` (agent keys
   only: `CHECK (NOT sandbox OR agent_id IS NOT NULL)`; `api_keys_one_principal` in
   `packages/db/src/schema.ts` also allows a key with neither principal, and `check_api_key_expiry`
   (0070) tests `agent_id` the same way) and `actions.sandbox boolean NOT NULL DEFAULT
false`. Both immutable after insert (trigger, like `api_keys.expires_at`, ADR-005 §10).
2. **Set from the key only:** the propose functions copy `sandbox` from the proposing key; never a
   body field (`sandbox` in a body is an unknown field, `400`).
3. **Isolation:** a trigger refuses an action whose `sandbox` differs from its key's.
   `actions.api_key_id` is nullable (older rows, `packages/db/src/schema.ts`): when it is null the
   trigger requires `sandbox = false`. The token,
   result and resolution paths treat a key and an action of different `sandbox` as not visible
   (generic `404`). RLS is unchanged: the columns live on tables that already have it.
4. **Budget guard:** a sandbox action reserves nothing. A trigger on `model_operations` refuses a
   row whose `action_id` is a sandbox action; `cost_reservations` links to an action only through
   `operation_id` → `model_operations`, so no hold can exist and `readBudget` cannot move. Its
   receipt cost is `{ state: "not_applicable", note: "sandbox" }` (`note`,
   `packages/contracts/src/api/cost.ts`).
5. **Managed mode (a deviation from merged F5 §1, B-Q5):** F5 §1 says managed mode uses the
   WordPress fake. This proposal makes v1 sandbox **delegated only** (`http.request`); a sandbox
   key proposing `cms.publish_post` is `422`. Managed sandbox against `packages/wordpress-fake`
   comes later.
6. **Reads:** `readMonthlyReport` and the anomaly counters leave sandbox actions out; the policy
   preview keeps them and marks each row `sandbox` (B-Q3).
7. **Receipt:** `sandbox: boolean`, always present (additive), C3 contract after the ADR.

**Interfaces C1 posts (after the ADR):**

```ts
// packages/db/src/actions/principals.ts: the principal carries it; propose reads it, never the
// body. Today it has orgId and agentId only.
interface AgentPrincipal {
  orgId: string;
  agentId: string;
  apiKeyId: string; // new
  sandbox: boolean; // new
}
// db: createApiKey(db, orgId, scopes, options?: ApiKeyOptions) is unchanged;
//     ApiKeyOptions gains `sandbox?: boolean` (agent keys only, like `trial`).
// db: readActionsForPreview rows gain `sandbox: boolean`
// db: errors: "sandbox_mismatch" (mapped to 404), "sandbox_managed_unsupported" (422)
```

**Contract and route changes C3 makes:** `POST /v1/api-keys` gains optional `sandbox: true`
(agent only, like `trial`; route is C2's); `ApiKey.sandbox`; receipt `sandbox`; preview row
`sandbox`; problem code for the managed refusal; api-spec §4.5a, §4.12 (sandbox left out), §6.4.

**Tests written first (two tenants, two sites each, a real and a sandbox key each):** a sandbox
key's action is `sandbox` and creates no reservation or model operation; the budget reading is
unchanged; A's sandbox key cannot get a token for A's real action nor B's (same `404`); a real
key cannot report on a sandbox action; a body `sandbox` field is `400`; the column cannot be
updated; the monthly report counts no sandbox action; the receipt says `sandbox: true`; a sandbox
`cms.publish_post` is refused and writes nothing.

### B.3 Open questions (each with a proposed default)

- **B-Q1.** Sandbox before or after the debut? **Default: after** (founder decision 3), ADR
  drafted now so the migration is ready.
- **B-Q2.** Does a sandbox action count against the daily action quota (ADR-005 §2.10)? **Default:
  yes**, to bound abuse.
- **B-Q3.** Does the preview include sandbox actions? **Default: yes, marked**, so a new customer
  with only sandbox actions sees something.
- **B-Q4.** May a key be both `trial` and `sandbox`? **Default: yes**; the two are independent.
- **B-Q5.** Managed sandbox in v1, as F5 §1 says, or delegated only? **Default: delegated only.**
  Reason: managed sandbox also needs a sandbox mark on `cms_sites` and a worker guard that a
  sandbox action never dispatches to a real site: a second migration and a `core` worker change,
  for a sandbox that may already move after the debut (B-Q1).
