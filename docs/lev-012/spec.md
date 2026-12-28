# LEV-012 — Delegated mode: schema slices and their tests (spec)

- Ticket: LEV-012 (with LEV-009 kill switch, LEV-013 verifiers, LEV-004 cost write paths)
- Owner: C1 Core · Gate: Codex (`core`)
- Source: ADR-006, ADR-007, ADR-008 (each lists its acceptance tests in its §5); Brief 34 A1–A6
- Rule 8: this file is merged before any code of the slices below.

## 1. Why the migration is split

Brief 34 names "migration 0024" (schema for ADR-006/007/008) and "0025" (cost write paths). One
migration for three ADRs is far above the limit of rule 11 (~400 hand-written lines per PR), and
it would put four concerns under one review. The work is therefore cut into **seven migrations,
one PR each**, in dependency order. The numbers shift by the split; a `need-migration` issue
from C2 takes the next free number when it arrives and goes first (Brief 34 A3).

| Slice | Migration (expected)     | Content                                                                                                                                                                                                       | ADR                            |
| ----- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| S1    | `0024_generic_actions`   | `actions.type` by format; `target_kind`; nullable CMS columns with the shape check; `execution_mode`; `evidence_level` with its trigger and the fill of existing rows; `verification_results.check` by format | ADR-006 §6, ADR-007 §2.1, §2.8 |
| S2    | `0025_policies`          | `policies`; `actions.policy_version`, `policy_decision`; evidence rules for `AUTHORIZED` / `DENIED`; scopes `policies:write`, `kill_switch:write`                                                             | ADR-008 §2.1–§2.4              |
| S3    | `0026_kill_switches`     | `kill_switches`, its functions and locks; `actions.api_key_id`; the checks in `claim_jobs` and on attempt insert                                                                                              | ADR-008 §2.5                   |
| S4    | `cost_action_operations` | `model_operations.kind = 'action'` with `action_id` and its own currency; `start_call`, `release_hold`; exact spent in the reserve step; the hold of a delegated action checked at commit                     | ADR-004b §1–§2, ADR-007 §2.6   |
| S5    | `execution_tokens`       | `execution_tokens` and `issue_execution_token`; job kinds `token_expiry`, `expire`; the delegated transitions and the deferred constraint; the switch check on token issue                                    | ADR-007 §2.3–§2.4              |
| S6    | `cost_usage_paths`       | self-reported usage (unique per org); `record_usage`, `record_provider_rejection`, `record_reconciliation`, `operator_settle_unknown`; overage and the budget block                                           | ADR-004b §1–§3, ADR-007 §2.6   |
| S7    | `execution_reports`      | `execution_reports` and `report_execution_result`; late reports; `evidence_level` from a report                                                                                                               | ADR-007 §2.5, §2.8             |

**Order and numbers (changed 29/11).** The table first had two slices here, tokens then cost.
That order cannot work: a token is issued only when the hold goes `RESERVED → PENDING`
(`start_call`), and a report settles through `record_usage`. So the cost paths are cut in two
and each goes before the slice that calls it: S4 → S5 → S6 → S7. S2 and S3 do not depend on
them and may land before, between or after; the later of S3 and S5 adds the switch check to
token issue. Migration numbers are no longer fixed here (`0025`–`0030` went to
`need-migration` issues and fixes): **each slice takes the next free number when its PR opens**,
and at most two migrations are open at a time (rule 11).

Code follows the schema, each PR under rule 11: adapter registry and the WordPress wrapper
(A4), delegated routes (A5, after C3's frozen contract), policy engine and kill switch (A6),
receipt fields.

## 2. Rules for every slice

1. Real PostgreSQL for every trigger, constraint, RLS and concurrency test (`*.pg.test.ts`).
2. Every test touching tenant data uses two tenants and two sites, including a peer tenant
   without a parent org (checklist item from escape #161: every condition with a nullable side
   is NULL-safe).
3. No existing test file is edited (rule 9). The LEV-002, LEV-003 and LEV-004 suites pass
   unchanged on every slice; a slice that needs an old test changed stops and asks.
4. Existing rows stay valid. Columns added to tables with data get a constant default (catalogue
   only) or are nullable. The only data change is the fill of `actions.evidence_level` in S1,
   derived from the event log; append-only tables are never updated.
5. New tables: RLS through `app_org_visible`, a same-org trigger for every parent reference,
   append-only triggers where the ADR says so, grants for `levyrail_app` limited to what the
   write paths need.
6. R1 in full for every slice: checklist, and an independent subagent review on a different
   model (this session runs Fable → subagent on opus).

## 3. S1 — generic actions (`0024_generic_actions`)

### 3.1 Schema

- `actions_type_known` → `actions_type_format`:
  `type ~ '^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$'`.
- `target_kind text NOT NULL DEFAULT 'cms_post'` in (`cms_post`, `generic`). **The default
  stays** (this corrects ADR-006 §2.7, which said new inserts must name the kind): every
  existing insert, the fixtures of the LEV-002/003 tests included, keeps producing a `cms_post`
  row without being edited (rule 9). Nothing is weakened: a row that defaults to `cms_post`
  must carry all CMS columns, so a generic row still has to say `generic`.
- `workflow_id`, `site_id`, `post_id`, `draft_version`, `source_draft_digest` nullable;
  `actions_target_shape`: `cms_post` ⇒ all five `NOT NULL`; `generic` ⇒ `site_id`, `post_id`,
  `draft_version`, `source_draft_digest` all `NULL` (`workflow_id` free).
- `execution_mode text NOT NULL DEFAULT 'managed'` in (`managed`, `delegated`); the default
  stays for the same reason. `actions_cms_post_managed`: a `cms_post` action is `managed` (the
  WordPress path has a dispatch job and attempts; a delegated action has neither, ADR-007 §2.2).
- `evidence_level text` nullable, in (`self_reported`, `observed`, `verified`).
- `guard_actions`: on insert, `evidence_level` must be `NULL`; on update, `evidence_level` joins
  the columns that only the event trigger may change. `target_kind` and `execution_mode` are
  immutable like every other column.
- `apply_action_event` computes `evidence_level` after applying the event (ADR-007 §2.8):
  `verified` if verification is `VERIFIED` and execution is `SUCCEEDED`; else `observed` if execution is `SUCCEEDED` or
  `FAILED` and the event that set it has source `dispatch` or `reconcile`; else `self_reported`
  if that event has source `report` or `operator`; else `NULL`. (Reports that do not move the
  axis arrive with S7, which extends the rule to "a report row exists".)
- Fill of existing rows: one `UPDATE` in the migration, by the same rule from `action_events`.
- `verification_results_check_known` → `verification_results_check_format`:
  `"check" ~ '^[a-z][a-z0-9_]{0,63}$'`.
- **Not changed in S1:** `check_verification_event` (0015) still requires a passing
  `rest_readback` and a passing `public_url` row for `VERIFIED`, and
  `verification_results_public_pass_has_address` still names `public_url`. So a new check name
  can be stored but cannot produce `VERIFIED` yet (fail closed). Generalising that rule to a
  verification plan (ADR-006 §2.6) is LEV-013 and gets its own section and migration.
- `check_refs_same_org` is used unchanged; S1 proves that it accepts `NULL` references and still
  refuses a cross-org one.

No route, adapter or worker **behaviour** changes in S1. The nullable columns force a type
narrowing in `packages/db/src/actions`, `apps/api/src/receipt-json.ts`, the action routes and
the worker's two target reads; for a `cms_post` action every answer is the same as before, and
a `generic` action gets the existing generic 404 until the delegated routes exist.

Fail closed until S5 (independent review of S1):

- `apply_action_event` lets execution leave `NOT_STARTED` only for a `cms_post` action. A
  `generic` action therefore cannot be queued or dispatched by any path; S5 adds the delegated
  transitions (ADR-007 §2.3).
- `check_publish_attempt` accepts an attempt only for a `cms_post`, `managed` action whose site,
  post and snapshot hash equal the attempt's, written NULL-safe (`IS NOT TRUE`). With nullable
  `site_id` / `post_id` the 0013 comparison would never raise for a generic action.
- A new trigger sorted before `action_events_apply` refuses an event whose `org_id` the session
  cannot see, before any trigger reads the action (pattern of #150): the status of another
  tenant's action is no longer disclosed by the state-mismatch error.

### 3.2 Tests (new file `packages/db/test/generic-actions.pg.test.ts`)

1. Upgrade: a database at 0023 holding `cms.publish_post` actions in several states (pending,
   succeeded by dispatch, succeeded and verified, unknown, failed by operator) migrates to 0024;
   each row is `cms_post`, `managed`, keeps its snapshot hash, and has the evidence level of the
   rule (null, `observed`, `verified`, null, `self_reported`).
2. Type format: `social.post`, `custom.x`, `http.request` accepted; `Publish`, `cms.`, `.x`,
   `a.b.c`, a 33-character domain refused.
3. Shape: `generic` with any CMS column set → refused; `cms_post` with any of the five missing →
   refused; `cms_post` + `delegated` → refused; `generic` + `managed` and `generic` + `delegated`
   accepted by the schema.
4. Immutability: updating `target_kind`, `execution_mode` or `evidence_level` directly is refused
   (also for the owner role); inserting an action with an `evidence_level` is refused; an insert
   that names neither column is a managed `cms_post` row.
5. Evidence level through events (managed, with the existing fixtures): after dispatch success →
   `observed`; after `VERIFIED` → `verified`; after a later verification `FAILED` → `observed`;
   `UNKNOWN` → null; operator `UNKNOWN → FAILED` → `self_reported`.
6. Tenant: a `generic` action is visible only to its org (two peer tenants without a parent
   org, plus an agency that sees its client's rows and not the peers'); a `generic` action referencing another org's `workflow_id` or agent is refused; RLS
   refuses an insert for another org.
7. One open per post still holds for `cms_post`; two open `generic` actions of one agent coexist.
8. `verification_results`: `http_check` accepted, `Http-Check` refused; append-only unchanged;
   a `VERIFIED` event citing only a passing `http_check` row is refused (0015's rule).
9. Fail closed: a `generic` action with an approval cannot be queued (`NOT_STARTED → QUEUED`
   refused); an attempt row for a generic action, with another tenant's site or with any site,
   is refused; an attempt whose site or post differs from its `cms_post` action is refused.
10. Oracle: tenant A inserting an event with tenant B's `org_id` and action id gets only the
    visibility error, never B's status. `claim_jobs` (no org context) still applies its
    lease-expiry events.
11. The whole existing suite of `packages/db`, `apps/api`, `apps/worker` and `tests/adversarial`
    passes with no test file changed.

## 4. S2 — policies (`0025_policies`)

Source: ADR-008 §2.1–§2.4, §5 items 1–7. No route and no policy engine in this slice: the
database stores versions and enforces that a recorded decision is consistent with the
authorization axis. The evaluation (ADR-008 §2.3) is code in `packages/actions-core` (A6) with
its own table-driven tests.

### 4.1 Schema

- `policies` (append-only): `id`, `org_id` → `organizations`, `version integer`,
  `document jsonb`, `document_hash text` (sha256 hex), `created_by_user_id` → `users`,
  `created_at`. Unique `(org_id, version)`; `version >= 1`; `jsonb_typeof(document) = 'object'`;
  `pg_column_size(document) <= 131072` as a backstop (the 64 KiB canonical limit is checked in
  code).
- **Version assigned by the database.** A `BEFORE INSERT` trigger increments the org's row in
  `policy_heads` (`org_id` primary key, `version`; no grant to any runtime role) under its row
  lock, sets `version` from it and `created_at = now()`; a version supplied by the caller is
  ignored. No advisory lock: anyone can take one, so a tenant could stall another org's publish
  (independent review of S2; the lesson of 0027). Under REPEATABLE READ or SERIALIZABLE a
  concurrent publish fails with a serialization error; publishing runs in READ COMMITTED.
- **Tenant.** RLS: `USING (app_org_visible(org_id))`, `WITH CHECK (org_id =
app_current_org_id())` — an agency session can read its clients' policies but **cannot write
  one**. The author must be a user of exactly that org (strict check, NULL-safe, as
  `cost_events.actor_user_id` in 0022; not the agency exception of `check_refs_same_org`).
  A visibility trigger sorted first refuses a row of an invisible org before any other trigger
  reads anything (pattern of #150).
- Grants: `levyrail_app` gets `SELECT, INSERT`. Append-only and no-truncate triggers.
- `actions`: `policy_version integer` (nullable) and `policy_decision text NOT NULL DEFAULT
'REQUIRE_APPROVAL'` in (`ALLOW`, `DENY`, `REQUIRE_APPROVAL`); both immutable through
  `guard_actions` (they are not in its list of changeable columns). On insert:
  `policy_version` set ⇒ `(org_id, policy_version)` exists in `policies`; `policy_version`
  null ⇒ `policy_decision = 'REQUIRE_APPROVAL'` (no policy means approval, ADR-008 §2.1), so
  an `ALLOW` or `DENY` always names the version that produced it.
- **Current version** (ADR-008 §2.2 "the active version at that moment"): on insert,
  `policy_version` equals the org's `policy_heads.version`, and is null exactly when the org has
  no policy. A stale version cannot decide, and "no policy" cannot be claimed once one exists.
  An app session is refused first for an org it cannot see, with the row-level-security error.
- **Settled where it is created** (ADR-008 §2.2, §4 rule 3): at commit of the transaction that
  inserts it, an `ALLOW` action is no longer `PENDING` and a `DENY` action is `DENIED` (deferred
  constraint). For both, the only event accepted from `PENDING` is the decision itself: they
  never end `REJECTED`, `CANCELLED` or `EXPIRED` in its place.
- `check_action_event_evidence` (deferred, at commit), replacing the `AUTHORIZED` rule of
  ADR-001a §1:
  - `→ AUTHORIZED` with `source = 'policy'`: the action's `policy_decision` is `ALLOW`, the
    actor is `system`, and it is the action's first authorization event;
  - `→ AUTHORIZED` with any other source: an `approve` row on the action's snapshot hash
    (as today) **and** `policy_decision = 'REQUIRE_APPROVAL'`;
  - `→ DENIED`: `source = 'policy'`, the actor is `system`, and `policy_decision = 'DENY'`.
- `check_approval`: refuses an approval row for an action whose `policy_decision` is not
  `REQUIRE_APPROVAL`.
- **Scopes `policies:write` and `kill_switch:write` are not in this slice** (changed 30/11).
  ADR-008 gives them to a person (they need `user_id`, like `approvals:decide`). An existing
  test (`apps/api/test/openapi-routes.test.ts`) builds an agent key holding every scope of
  `API_KEY_SCOPES` except `approvals:decide`, so adding two person-only scopes turns it red, and
  no existing test is edited without a decision (rule 9; question in the issue "Câu hỏi founder
  30/11–2/12"). The scopes and their constraint come in their own small migration, with the
  routes that need them (A6). **Decided 30/11 (founder, #278 point 1): see §4.3.**

### 4.2 Tests (new file `packages/db/test/policies.pg.test.ts`)

1. Versions: first insert → 1, next → 2; a supplied version is ignored; two concurrent inserts
   for one org → N+1 and N+2 (never equal, no unique-violation surfaced); another org starts
   at 1.
2. Append-only: update, delete and truncate refused, also for the owner role.
3. Tenant (two tenants without a parent, plus an agency with one client): A cannot read or
   insert B's policy; the agency reads its client's policy and cannot insert one; a client
   policy authored by an agency user, or by another tenant's user, is refused; probing with
   another tenant's ids returns only the RLS error.
4. Action columns: default insert → `REQUIRE_APPROVAL`, null version; `ALLOW` or `DENY` with
   a null version refused; a version that does not exist for that org refused (also the number
   of another org's policy); both columns immutable (also for the owner with the session flag).
5. `ALLOW`: a `PENDING → AUTHORIZED` event with source `policy` commits with no approval row;
   the same event for a `REQUIRE_APPROVAL` or `DENY` action fails at commit; with a non-system
   actor it fails; an approval row for an `ALLOW` action is refused.
6. `DENY`: `PENDING → DENIED` with source `policy` commits and closes the action; a `DENIED`
   event for a `REQUIRE_APPROVAL` action fails; an approval for a `DENY` action is refused; no
   event leaves `DENIED`.
7. `REQUIRE_APPROVAL`: the existing approval path is unchanged (LEV-002 suite passes with no
   test file edited); `AUTHORIZED` with source `policy` fails at commit.
8. A new policy version does not change `policy_version` of existing actions.
9. (Moved with the scopes to their own slice: a key with `policies:write` or
   `kill_switch:write` and no user is refused; an agent key cannot hold them.)
10. Current version: a stale, future or foreign version number is refused; a null version is
    refused once the org has a policy; after a publish the next action must name the new
    version and older actions keep theirs; an insert for an invisible org gets only the
    row-level-security error.
11. Settled: an `ALLOW` or `DENY` action left `PENDING` at commit is refused; so is one whose
    first event is `REJECTED`, `CANCELLED` or `EXPIRED`.
12. Lock: a tenant holding every lock it can take (the guessed advisory key included) does not
    delay another org's publish; the runtime role cannot read, lock or write `policy_heads`.

### 4.3 S2b — the two scopes (`0036_person_only_scopes`, added 30/11)

Founder decision of 30/11 (#278 point 1, option (a)): the scopes go in, a person-only scope
needs a user, and the one statement that builds the key in
`apps/api/test/openapi-routes.test.ts` may leave them out (own commit, no assertion changed).

- `API_KEY_SCOPES` gains `policies:write` and `kill_switch:write`; `api_keys_scopes_known` is
  rebuilt from the list.
- New check `api_keys_person_scopes_need_user`: a key holding either scope has `user_id`.
  `api_keys_decide_needs_user` stays as it is. With `api_keys_one_principal` this means an agent
  key can never hold them (ADR-008 §2.1, §2.5: an agent does not rewrite its own policy or clear
  its own switch).
- Trigger `api_keys_person_scopes_own_org` (insert): the user of such a key belongs to
  **exactly** the key's org. The principal check of 0013 lets a parent agency's user be the
  person of a client's key (ADR-001 §2, approvals); ADR-008 §2.1 and §2.5 say "a user of that
  org" for policies and switches, so that allowance stays for `approvals:decide` alone.
- `PERSON_ONLY_SCOPES` (exported from `@levyrail/db`) names the three scopes of that kind, so
  the key route of C2 and later tests do not repeat the list.
- No route reads the scopes yet (A6). No existing key holds them, so the checks validate on any
  database. Forward-only.

Tests (new file `packages/db/test/api-key-scopes.pg.test.ts`, tenants A and B):

1. The code lists both scopes; the person-only set is exactly the three.
2. An agent key and a key with no principal are refused with either scope, alone or among
   others, in both tenants; no row is left.
3. The owner role is held to the same check.
4. A person's key holds them (alone, and all three together), in each tenant.
5. Another tenant's user cannot be the person of the key.
   5a. Agency and client: the agency's user is refused as the person of a client's key holding
   either scope (also for the owner role), and is still accepted with `approvals:decide` alone;
   the client's own user is accepted; a client's user is refused on an agency key.
6. An unknown scope is still refused; `approvals:decide` on an agent key is still refused.

## 5. S3 — kill switch (`0026_kill_switches`)

Source: ADR-008 §2.5, §5 items 8–11. This slice gives the switch, its audit trail and the stop
of **managed dispatch**. Refusing propose is route code (A6). Refusing and revoking execution
tokens arrives with their table in S5, which extends the same functions and locks.

### 5.1 Schema

- `kill_switches` (append-only; the state of a switch is its latest row by `seq`): `id`,
  `seq bigint GENERATED ALWAYS AS IDENTITY`, `scope` (`global` | `org` | `api_key`), `org_id`
  → `organizations` (null only for `global`), `api_key_id` → `api_keys` (set only for
  `api_key`), `state` (`on` | `off`), `actor_kind` (`user` | `operator`), `actor_user_id` →
  `users`, `actor_label`, `reason` (non-blank), `occurred_at` (database clock).
- Shape checks: `global` ⇔ `org_id` and `api_key_id` null and `actor_kind = 'operator'`;
  `org` ⇔ `org_id` set, `api_key_id` null; `api_key` ⇔ both set; `org` and `api_key` rows have
  `actor_kind = 'user'`; `user` ⇔ `actor_user_id` set and `actor_label` null; `operator` ⇔
  non-blank `actor_label` and no user.
- Same-org, strict and NULL-safe: the key and the acting user belong to exactly `org_id`.
- **No INSERT for the runtime role.** Rows are written only by:
  - `set_kill_switch(p_scope, p_api_key, p_state, p_actor_user, p_reason)` — `SECURITY
DEFINER`, granted to `levyrail_app`; the org is `app_current_org_id()` (never an argument);
    refuses a null org, a key or user of another org, the `global` scope and a blank reason;
  - `set_global_kill_switch(p_state, p_actor_label, p_reason)` — not executable by
    `levyrail_app` (revoked from `PUBLIC`); for the operator role only.
    A call that does not change the state writes nothing and returns the current row.
- Read: RLS lets a tenant read the `org` and `api_key` rows of orgs it can see; `global` rows
  are invisible to the runtime role. `kill_switch_covers(p_org, p_api_key)` (`SECURITY
DEFINER`, granted) returns the covering scope (`global`, `org`, `api_key`) or null, and
  refuses an org the session cannot see — no reason, label or actor ever leaves it.
- **Locks** (ADR-008 §2.5 as amended 30/11 and 1/12: row locks, never advisory locks; a gate
  row and a hold row per scope — founder decision on issue #278, 30/11 23:40, option b).
  Each scope (`global`, `org:<uuid>`) has two rows with the same key: the **hold** row in
  `kill_switch_locks (scope_key text PRIMARY KEY)` (S3a) and the **gate** row in
  `kill_switch_gates (scope_key text PRIMARY KEY)` (S3b; its own table, so the hold table and
  what S3a asserts about it stay as they are). The two `global` rows are seeded by the
  migrations, and S3b gives a gate to every hold row that exists; an org's two rows are
  created on first use (`INSERT … ON CONFLICT DO NOTHING`). For both tables: **no grant to any
  runtime role**, RLS on with no policy, no update or delete ever (append-only guard); only
  the functions below touch them. A scope whose gate or hold row is missing is an error,
  never passed silently.
  - Why two rows: PostgreSQL does not queue row locks fairly. While a setter waits for
    `FOR UPDATE` on a row that is held `FOR SHARE`, a later `FOR SHARE` is still granted at
    once, so under overlapping dispatches "switch on" could wait for ever (measured on
    PostgreSQL 16 and 17). Exclusive requests on one row do queue in order; the gate uses that.
  - A **setter** (`set_global_kill_switch`: the `global` scope; `set_kill_switch`: the org's
    scope, for both `org` and `api_key`) locks its scope's gate row `FOR UPDATE` and keeps it
    to commit, then locks the hold row `FOR UPDATE`, then reads the state and writes.
  - A **guarded insert** passes a scope like this: it locks the gate row `FOR UPDATE` inside
    a subtransaction that is rolled back at once (the lock is released; the insert only
    queued behind any setter that holds or waits for the gate), then locks the hold row
    `FOR SHARE` and keeps it to commit. It passes `global` first, then its org, **before** it
    reads the switches, and reads them with a fresh snapshot (READ COMMITTED only; a guarded
    insert under REPEATABLE READ or SERIALIZABLE is refused).
  - So: from the moment a setter holds its gate, **no new guarded insert of that scope gets
    through**; the setter waits only for the inserts that already hold the hold row (short
    transactions: the attempt is committed before the CMS call). Once "on" has committed, no
    guarded insert that read "off" is still uncommitted. Guarded inserts do not block each
    other beyond the instant at the gate.
  - No cycle: a setter touches the rows of one scope only, gate then hold. A guarded insert
    takes `global` then its org. It can wait while holding one lock only: the `global` hold
    row, at its org's gate. The org setter it then waits behind waits only for inserts that
    already hold the org's hold row, and those wait for nothing more.
  - Scope of a wait: an org's setter delays guarded inserts of that org only; the global
    setter delays every org's.
  - **A setter's wait is bounded, and a setter that gives up has switched nothing** (C4's
    review of this section). The code that calls a setter runs it in its own transaction with
    an explicit `lock_timeout` (`LEVYRAIL_KILL_SWITCH_WAIT_MS`, default 20 000; never the
    pool's default). While the setter waits, new guarded inserts of its scope are stopped at
    the gate. If the wait ends first, PostgreSQL raises `lock_not_available` (SQLSTATE
    `55P03`): the transaction is rolled back, **no row is written, the gate is released and
    dispatch goes on** — the switch is still off. The caller is told exactly that (route:
    `503 kill_switch_busy`, retryable, "not switched; try again"); it is never answered as
    done, and nothing retries on its own. So a session that keeps a guarded-insert
    transaction open can keep a switch from turning on for as long as it lives: the time limit
    on runtime transactions (issue #435) is what ends such a session, and is **a condition of
    S3b reaching production** (the limit on an idle transaction — 15 s for the runtime roles
    in #435 — must be shorter than the wait, 20 s by default, so that the setter outlasts an
    idle holder and at worst one retry succeeds). _(Amended 1/12, review of #527.)_ The route
    never waits past its own request budget: the wait is
    `min(LEVYRAIL_KILL_SWITCH_WAIT_MS, budget − 2 s)`, **8 s at the default 10 s budget**, so the
    condition holds only where the idle limit of the runtime roles is below that effective
    wait (or the route has a longer budget). Until it does, a person may have to send the
    request again a few times while a holder sits idle; each answer is `kill_switch_busy` and
    switched nothing. Which of the two to change is C2's (pool and start-up), issue to follow.
    _(Amended 3/12, #542 item 2.)_ The route now has its own request budget,
    `max(budget, LEVYRAIL_KILL_SWITCH_WAIT_MS + 2 s)` (22 s at the defaults; `killSwitchBudgetMs`,
    #713), and the setter waits by it: the configured wait in full, **20 s at the defaults**,
    above the 15 s idle limit of the runtime roles, so the condition above holds at the
    defaults. Only an app built without the start-up configuration keeps the ordinary budget
    less 2 s (8 s), never below 0.5 s.
  - **Lock order of a guarded insert.** In its transaction: first the action's own lock
    (`lockAction`, which already serialises everything that moves one action), then the kill
    switch pass, and before the pass no row lock that another guarded insert could need.
    Otherwise an insert holding a hold row and waiting for such a row, a second insert holding
    that row and waiting at the gate, and a setter waiting for the first would form a cycle.
    PostgreSQL would detect it and abort one of them — safe, because an aborted insert wrote
    no attempt and so no CMS call follows (hard rule 5) — but it would surface as a sporadic
    failure. The pass is taken in one place only (the attempt insert's check), and **once per
    transaction: a second guarded insert in the same transaction is refused** (SQLSTATE
    `55000`). A transaction that holds a hold row and came to a gate again could wait there
    for a setter that waits for it, and PostgreSQL might abort the setter (`40P01`) to break
    the cycle. The mark is a shared advisory lock of the transaction keyed by the transaction's
    own id (checked in `pg_locks`): the session cannot release or reset it, it is undone when
    a savepoint is rolled back (an insert refused with `LRW01` inside a savepoint leaves none),
    and a session that takes it itself only has its own inserts refused (review of #496, F2).
    A setter refuses a transaction that already made a guarded insert (same cycle, same
    SQLSTATE). `claim_jobs` never waits for a row lock: the lapsed-claim reset uses
    `FOR UPDATE SKIP LOCKED` (review of #496, F1).
  - No session outside these functions can take, hold or see these locks.
  - Slices: S3a (0037) has the hold rows and the setters' exclusive lock on them; S3b adds
    the gate table, the gate step in the setters and the guarded insert, in its own
    migration.
- `actions.api_key_id` (nullable, → `api_keys`, same org, immutable): the key that proposed
  the action, set from the credential by the propose code (A5/A6). Null on older rows, which
  only the `org` and `global` scopes cover.
- Managed dispatch:
  - `check_publish_attempt` (insert of an attempt row) takes the shared locks and raises
    `kill_switch_active` (SQLSTATE `LRW01`; `LRK01` is the key limit of 0033) when the action's org, its `api_key_id` or the
    system is covered: **no attempt row, so no write** (the attempt is always committed before
    the CMS call, ADR-001 §6);
  - `claim_jobs` does not claim a `dispatch` job of a covered action. Its handling of expired
    leases is unchanged where an attempt was already made (it still goes to reconciliation).
    A claimed `dispatch` job of a covered action whose lease expired and that has **no**
    attempt (a paused one) is put back to `queued`, not handed out: a claimed job can be
    cancelled only with its claim token, and nobody holds the token of a lapsed claim, so
    otherwise the action could be neither cancelled nor expired while the switch is on
    (ADR-008 §2.5: cancel is still accepted). `verify` and `reconcile` jobs are unaffected;
  - an attempt insert that is invalid anyway (action not `DISPATCHING`, wrong target) is
    refused with its own error as before; `LRW01` is said only of an attempt that would
    otherwise be made;
  - the worker treats `LRW01` as "paused": it writes nothing and lets the claim lapse. With no
    attempt row the job is claimed again later (ADR-001a §3), which `claim_jobs` allows only
    when the switch is off. The action stays `QUEUED`; its expiry still applies.

### 5.2 Tests (new file `packages/db/test/kill-switches.pg.test.ts`; worker test in `apps/worker`)

1. Audit: on, off, on → three rows in `seq` order with actor and reason; a repeated "on" writes
   no row; update, delete and truncate refused (also for the owner); a blank reason refused.
2. Shape: every forbidden combination of scope, org, key and actor is refused.
3. Tenant (two tenants without a parent, two sites, plus an agency with a client): A switching
   with B's key or B's user is refused; A cannot read B's rows; `kill_switch_covers` for B's org
   from A's session is refused; a switch on A, or on one key of A, leaves B and A's other key
   uncovered; the agency cannot switch its client with an agency user.
4. Global: `levyrail_app` cannot execute `set_global_kill_switch` and cannot insert a row
   directly; with the global switch on, every org is covered and a tenant sees only the scope.
5. Dispatch: with a switch on (each scope), `claim_jobs` returns no `dispatch` job of a covered
   action and still returns `verify` and `reconcile` jobs and other orgs' dispatch jobs; an
   attempt insert for a covered action fails with `LRW01` and leaves no row; after "off" the
   job is claimed and the attempt is accepted.
6. Race (real PostgreSQL, separate connections): an attempt insert holding the shared hold
   lock makes "switch on" wait; after both commit, the attempt exists and was committed first.
   "Switch on" holding its locks makes the attempt insert wait and then fail. Never: "on"
   committed before an attempt that read "off".
   6b. Not starved (founder, 30/11 23:40): while an attempt insert A1 of org A is open and
   "switch on" for A is waiting for it, a second attempt insert A2 of org A that starts
   **after** the setter does not get through: it waits until the setter has committed and then
   fails with `LRW01`; A1, which started **before**, was never blocked and its attempt was
   committed first. The same with a stream of overlapping inserts: the setter commits as soon
   as the inserts that were open when it arrived have ended.
   6c. Scope of the wait: while A's setter waits, an attempt insert of org B gets through at
   once; while the global setter waits, attempt inserts of A and of B both wait, and both fail
   with `LRW01` after it commits. An `api_key` switch of A delays A's inserts only.
   6d. A setter that gives up: an attempt insert keeps its transaction open longer than the
   setter's `lock_timeout` → the setter fails with `55P03`, no `kill_switches` row exists, the
   switch is still off, and a new attempt insert of that org gets through at once (the gate
   was released). Never: an answer that says "on" while the switch is off. After the open
   transaction has ended, the same setter call succeeds.
   6e. One pass per transaction: a second guarded insert in one transaction is refused and
   the first is rolled back with it; an insert refused with `LRW01` inside a savepoint does
   not stop the next one in the same transaction. A gate for every hold row; a scope whose
   gate row is missing is not passed.
   6a. Locks cannot be taken from outside: `levyrail_app` and `levyrail_auth` cannot read, lock,
   insert, update or delete `kill_switch_locks`; a session that holds **any** advisory lock
   (every key, shared or exclusive, for the whole test) delays neither "switch on" nor a
   guarded insert; a guarded insert under REPEATABLE READ is refused; the lock rows of an org
   that never had a switch are created by the first guarded insert, and two concurrent first
   inserts both succeed; a guarded insert leaves no lock on a gate row (a second session locks
   the gate at once while the first is still open).
7. Lease expiry under a switch: a dispatch job whose attempt exists and whose lease expires
   still becomes `UNKNOWN` with a `reconcile` job (rule 5 is not suspended by the switch),
   and that job is handed out to a worker that runs reconciles. A paused job (claimed, lease
   expired, no attempt) of a covered action is not handed out and is `queued` again: the
   action can be cancelled while the switch is on; after "off" the job is claimed.
8. Worker, real loop and fake CMS, two tenants: switch on for A → within one poll interval A's
   queued action is not published (write counter 0) while B's is; switch off → A's action is
   published once.
9. `actions.api_key_id`: another org's key refused; immutable; null accepted.

### 5.3 Account lock (ADR-005 §2.4, issue #191 point 9; migrations 0042 and 0043)

The lock of ADR-005 §2.4 is the org kill switch written by the operator. Founder, 2/12/2026 (#278,
answer to comment 7348165295): rule-9 permission for the one merged case that refused such a row.

**0042 — the lock itself.**

- `kill_switches_scope_shape`: an `org` row may be written by `user` or by `operator`; `api_key`
  stays `user` only, `global` stays `operator` only.
- `org_locked(org) → boolean`: the latest `org` row of that org is `on` **and** its
  `actor_kind` is `operator`. Internal (no runtime role executes it).
- `lock_account(account_org_id, actor_label, reason)` and `unlock_account(account_org_id,
actor_label, reason)`: (both through the internal `set_account_lock`) executable by the owner only, as `set_global_kill_switch` (no operator
  role exists yet); READ COMMITTED only. The account is the org named **and every org directly
  under it** (`parent_org_id`), taken in `id` order. An unknown org is refused. In one transaction,
  per org: `lock_account` writes an `on` row of the operator unless the org is already locked —
  **also when the customer's own switch is already on** (otherwise the org would not be locked);
  `unlock_account` writes an `off` row of the operator for each org that is locked and touches
  no other org. Each written row comes with one `auth_events` row (`account_locked` /
  `account_unlocked`, no user). Both return the rows they wrote. Label and reason follow the note
  rule of §5.1. Every other ADR-008 effect follows from the row being an `on` org switch.
- **Scope in time (C4 review of #627, N1).** A lock covers the org named and the orgs directly
  under it **at the time of the call**. An org created under the account afterwards, and an org
  two levels down, is not locked. No route creates a workspace under an existing account today
  (only the first sign-in creates the pair); a later route that does must refuse while
  `org_locked` of the parent is true.
- **Waiting (N2).** `lock_account` and `unlock_account` keep the gate of every org already
  handled until commit and set no `lock_timeout` themselves: the operator sets one before the
  call (`SET lock_timeout = '20s'`), so an idle transaction of a tenant cannot hold the command,
  and the orgs behind it, for long. The operator runbook says so when it gains the lock command.
- **The restrictive read policy leaves `global` rows alone** (CI of #627): it is `scope = 'global'
OR actor_kind = 'user'`, so `global` rows stay under the permissive policy of 0037 only, and a
  permissive policy opened by mistake still shows the operator's global row to `rls-smoke`.
- **A user cannot change the org switch of a locked org.** `set_kill_switch` with scope `org`,
  `on` or `off`, raises SQLSTATE `LRW02` (`account_locked`) while the org is locked; nothing is
  written. The check is made under the switch's locks (inside `apply_kill_switch`), so it cannot
  race with `lock_account`. The `api_key` scope is not refused here (authentication is, 0043).
- **Unlock restores the customer's own org switch (founder, 2/12/2026, #278 comment of 19:48
  Warsaw and #657 §4; migration 0045; replaces the "known consequence" of 0042).** An unlock must
  not silently let actions run that the customer had stopped. For each org it unlocks,
  `unlock_account` looks at the org-switch row written just before the lock row (the row with
  the next lower `seq` for that org): when that row is `on` (it is then a row of a user), the
  unlock writes, in the same transaction and under the same gate, first the operator's `off` row
  and then an `on` row that repeats that earlier row (`actor_kind = 'user'`, the same
  `actor_user_id` and the same `reason`). Nobody outside the transaction ever sees the switch
  off. When the earlier row is `off`, or there is none, only the operator's `off` row is written,
  as before. The repeated row is told from one the customer wrote by the operator's `off` row
  directly before it, in the same transaction. `unlock_account` returns every row it wrote; one
  `auth_events` row (`account_unlocked`) per org unlocked, as before. Locks and unlocks made
  before 0045 are not rewritten.
  Tests (two tenants, an account with two workspaces): (a) the customer's switch on before the
  lock → on after the unlock, with the customer's user and reason, `kill_switch_covers` still
  says `org`, the org is not locked and the user can switch it off; (b) off (or never set)
  before the lock → off after the unlock; (c) lock, unlock, lock, unlock keeps (a) and (b);
  (d) one workspace on and the other off under one account → each gets its own state back;
  (e) the other tenant's switch is untouched throughout; (f) the tenant still reads no reason or
  label of the operator.
- **The operator's reason and label never reach a tenant** (ADR-008 §2.5). The read policy of
  `kill_switches` shows the runtime role only rows with `actor_kind = 'user'` of a visible org.
  Because the latest row of a switch may now be one the tenant cannot see, the state is read
  through `kill_switch_state(org) → (scope, api_key_id, state, since)`: the latest row of the org
  switch and of each key switch of a **visible** org (another org is refused, as
  `kill_switch_covers`), never a reason, a label or an actor. `GET /v1/kill-switch` reads it
  (same answer as before for rows of users). `set_kill_switch` returns the current row as before;
  when that row is the operator's (possible only for "off" asked after an unlock) the returned
  `reason` is the fixed text `set by the operator` and `actor_label` is null.
- Tests (`packages/db/test/account-lock.pg.test.ts`, two tenants without a parent, an account
  with two workspaces, two sites): shape (org by operator accepted, api_key by operator
  refused); `levyrail_app` and `levyrail_auth` cannot execute `lock_account`, `unlock_account`
  or `org_locked`; lock of account X locks both its workspaces and neither tenant A nor B; a
  lock over the customer's own "on" writes a row and locks; a second lock writes nothing; a user
  of a locked org gets `LRW02` for org `on` and `off` and no row is written, and can still switch
  a key; another tenant's user is unaffected; unlock writes `off` only for locked orgs and the
  user can switch again; the tenant reads no operator row, and neither reason nor label through
  `kill_switch_state` or `set_kill_switch`; `kill_switch_state` of another org is refused and of
  an org after unlock says `off` with the unlock's time; a locked org is covered (`kill_switch_covers` says `org`, which is what stops dispatch and proposals, §5.2 case 5) and another tenant is not; `auth_events` has one row per
  written switch row; a lock under REPEATABLE READ is refused.

**0043 — what reads the lock (#516).**

- `sign_in_with_magic_link` raises SQLSTATE `LRS02` (`account_locked`) when the person exists and
  the org of their user is locked: before anything is created, and the exception rolls the
  statement back, so **the token is not consumed** (as `LRS01`). A new address cannot be locked.
- `find_api_key` returns a `locked` column (`org_locked` of the key's org), so a key lookup stays
  one call. `resolve_session` is unchanged (its row is pinned by a merged test); the session's
  lock is read by a separate function, `session_locked(id, secret_hash) → boolean`, with the
  same credential and in the same statement (the precedent is `session_email` of 0032):
  executable by `levyrail_app` only; `NULL` unless the id **and** the hash match a session.
  In TypeScript `locked` is present (and `true`) unless the database said a plain `false`.
- The sign-in check takes no switch lock: a lock committed right after it does not stop that
  sign-in. What refuses a locked account is the lookup of every request, not the absence of a
  session. Sign-in looks at the org of the person's user only (the lookups do the same;
  `lock_account` locks the account and its workspaces together).
- The routes (`403 account_locked` for `LRS02` and on every route when `locked`, `GET
/v1/session` `locked`) are C2's (#516).
- Tests: two tenants; a locked person's valid token → `LRS02`, no session, no `signed_in` event,
  the token still works after the unlock; the other tenant signs in meanwhile; `locked` is true
  for the locked org's key and session and false for the other tenant's; `session_locked` is
  `NULL` for a wrong secret; the mapping fails closed (`packages/db/test/lock-mapping.test.ts`).

## 6. S4 — the cost operation of an action (`cost_action_operations`)

Source: ADR-004b §1–§2, ADR-007 §2.2 steps 1–2, §2.6 "Hold", §5 items 9 and 11;
`docs/lev-004/spec.md` §9.1. Brief 34 A2, first half. No route in this slice.

### 6.1 Schema

- `model_operations` (the table keeps its name):
  - `kind` gains `action`; new `action_id` → `actions` (same org, unique where set, immutable)
    and `currency` (three upper-case letters);
  - `workflow_id`, `provider`, `model`, `price_version_id`, `max_input_tokens`,
    `max_output_tokens` become nullable. Shape check: `generate` ⇔ all of them set, `action_id`
    and `currency` null (every existing row); `action` ⇔ `action_id` and `currency` set, all of
    them null;
  - `cost_cap_micros` is the estimate for an `action`: an integer ≥ 0 (`"0"` is a valid,
    explicit estimate, founder decision of 29/11); it stays > 0 for `generate`.
- The reserve step (`check_reservation_start`) and `stamp_cost_rows` take the currency of an
  `action` operation from its `currency` column and refuse a budget of another currency
  (nothing is converted). A reservation still holds exactly the cap.
- **Exact spent** (ADR-004b §1) replaces the upper bound of 0019 in the reserve step: per
  operation reserved on the budget, for the UTC month of the hold being made, the reconciled
  amount if it has one, otherwise the metered amount, plus adjustments, by the month of each
  entry's `occurred_at`; `overage` entries are never added. `spent + held + cap ≤ limit` is
  compared as exact rationals (no rounding, no float). Held is unchanged: live `RESERVED` plus
  every `PENDING`.
- **A delegated action has its hold at commit**: deferred constraint on `actions` — a row with
  `execution_mode = 'delegated'` has exactly one `action` operation, of its org, whose
  reservation exists. And its mirror on the authorization axis: when a delegated action is
  `DENIED`, `REJECTED`, `CANCELLED`, `EXPIRED` or `INVALIDATED` at commit, its hold is not `RESERVED` (it was
  released in the same transaction; a hold that already left `RESERVED` is untouched).
- Write paths, `SECURITY DEFINER`, `search_path` with `pg_temp` last, executable by
  `levyrail_app` only, the org from `app.org_id` (never an argument), budget lock then
  reservation lock, one cost event each:
  - `start_call(p_operation)` — `RESERVED → PENDING`; refused when the hold has expired on the
    wall clock (`hold_expired`) or the budget is blocked (`budget_blocked`);
  - `release_hold(p_operation, p_reason)` — `RESERVED → RELEASED` with a non-blank reason;
    returns false and writes nothing when the hold is already released (two concurrent releases
    → one event, one `released_at`); refused for `PENDING`, `METERED`, `RECONCILED`.
    Errors start with their code (`packages/db` maps them to `HoldError`): `operation_not_found`
    (unknown, another tenant's, or no org in the session), `hold_not_reserved` (the hold already
    left `RESERVED`), `hold_expired`, `budget_blocked`.
- Delivery (amendment of 3/12): S4 ships as S4a `0050_cost_action_operations` (schema, currency,
  exact spent; tests 1–5), S4b `0051_cost_hold_paths` (the two write paths and the mirror
  constraint; tests 7–9 and the second half of 6, in `cost-hold-paths.pg.test.ts`) and S4c (the
  constraint "a delegated action has its hold at commit" and the first half of test 6), which
  waits for a rule-9 decision on the fixtures of merged tests (issue #278).
- The runtime role still has no INSERT on `cost_events`. It keeps INSERT on `model_operations`
  and `cost_reservations` (the reserve step is a trigger, whoever inserts).
- TypeScript: readers of `model_operations` narrow by `kind`; `packages/model-gateway` reads
  only `generate` rows and its tests pass unchanged.

### 6.2 Tests (new file `packages/db/test/cost-action-operations.pg.test.ts`)

Two tenants without a parent, two sites, one budget each; plus a second currency.

1. Shape: every forbidden mix of `kind` and columns is refused; existing `generate` rows and
   the LEV-004 suites are unchanged; `action_id` of another org refused; a second operation for
   one action refused; `action_id` and `currency` immutable.
2. Estimate `"0"`: accepted, holds 0, counts 0; a negative or fractional estimate refused.
3. Currency: an `action` operation in a currency other than the budget's is refused at the
   reserve step, and no row stays.
4. Budget at the limit (ADR-007 §5 item 11): two concurrent proposals whose estimates fit only
   once → one hold, the other `budget_exceeded`; same under REPEATABLE READ (one succeeds, the
   other fails, never both).
5. Exact spent: with metered entries of fractional amounts (owner-inserted fixtures until S6),
   a hold that fits by less than one micro-unit is admitted and one that exceeds by less than
   one is refused; an entry of the previous month does not count; an `overage` entry is not
   added twice; a `RELEASED` hold counts nothing.
6. Hold at commit: a delegated action inserted without its operation fails at commit; with it,
   commits. A delegated action taken to `DENIED` / `REJECTED` / `CANCELLED` / `EXPIRED` without
   releasing its hold fails at commit; with `release_hold` in the same transaction it commits,
   and the budget's held amount drops by exactly the estimate.
7. `start_call`: moves a live hold once; a second call refused; an expired hold refused even
   when the transaction began before expiry; a blocked budget refused; no org in the session
   refused; tenant A cannot start or release B's operation (same generic error as unknown).
8. `release_hold`: two concurrent calls → one event; blank reason refused; a `PENDING` hold
   refused (an unknown outcome keeps its hold).
9. Grants and paths: the runtime role cannot insert a cost event; both functions revoked from
   `PUBLIC` and from `levyrail_auth`; temporary objects named like the tables change nothing.

## 7. S5 — execution tokens (`execution_tokens`)

Source: ADR-007 §2.3, §2.4, §5 items 1–6, 14–16. The HMAC and the token string are code
(`packages/actions-core`, A5); the database stores the row and enforces the single issue.

### 7.1 Schema

- `execution_tokens` (RLS; no INSERT, UPDATE or DELETE for the runtime role): `id`, `org_id`,
  `action_id` (**unique**), `snapshot_hash` (hex SHA-256), `reservation_id` →
  `cost_reservations`, `api_key_id` → `api_keys`, `kid`, `token_hash` (hex SHA-256, unique),
  `idempotency_key`, `issued_at`, `expires_at` (whole seconds, `issued_at <` … `≤ issued_at +
600 s`), `redeemed_at`, `revoked_at`. Same-org, strict and NULL-safe, for every reference. The
  tenant reads its rows without `token_hash`.
- `issue_execution_token(p_action, p_token_id, p_api_key, p_kid, p_token_hash, p_expires_at,
p_idempotency_key)` — `SECURITY DEFINER`, `levyrail_app` only, org from `app.org_id`. Under
  the action lock it requires all of ADR-007 §2.3 items 2–5 (delegated, `AUTHORIZED`, not
  expired, execution `NOT_STARTED`, no token row, the key is an agent key of the action's own
  agent) and, once kill switches exist, item 1 with the shared locks of §5.1 (`LRW01`). It
  checks `p_expires_at` against the **database** clock after the locks, then writes together:
  the token row, the execution event `NOT_STARTED → DISPATCHING` (source `token`), `start_call`
  on the action's hold, and a `token_expiry` job with `run_after = expires_at`.
  A second call with the same `p_idempotency_key` returns the stored row (`replayed = true`,
  nothing written); with another key it raises `token_already_issued`.
- `apply_action_event`: for a delegated action, `NOT_STARTED → DISPATCHING` is accepted only
  with source `token` and a token row of this transaction; `QUEUED` and a `dispatch` job are
  refused. For a managed action nothing changes.
- Jobs: `kind` gains `token_expiry` and `expire`. Deferred constraint: a delegated action that
  is `DISPATCHING` at commit has an open `token_expiry` job.
- `expire_execution_token(p_action)` (worker, under its claim): when the token is unredeemed
  and `expires_at ≤ clock_timestamp()`, or it is revoked, execution `DISPATCHING → UNKNOWN`
  (reason `token_expired` or `token_revoked`), no network. The hold stays `PENDING`.
- `expire_action(p_action)` (worker, the `expire` job queued at propose): authorization
  `PENDING` or `AUTHORIZED` with execution `NOT_STARTED` and `expires_at` passed → `EXPIRED`
  and `release_hold`, one transaction. An action whose token was issued is not expired by it.
- Leaving `UNKNOWN` for a delegated action: the operator decision of ADR-001c gains
  `confirmed_executed` (`UNKNOWN → SUCCEEDED`, source `operator`, user of the action's own org,
  non-blank note), delegated only.

- Delivery and detail (amendment of 3/12): S5 ships as S5a `0052_execution_tokens` (the table,
  `issue_execution_token`, the transitions, the job kinds and the `token_expiry` constraint, the
  kill switch; tests 1–7 and 11) and S5b (`expire_execution_token`, `expire_action`,
  `confirmed_executed`, the worker; tests 8–10). In S5a:
  - `issue_execution_token` returns the stored row without its hash (`token_id`, `action_id`,
    `org_id`, `snapshot_hash`, `reservation_id`, `kid`, `issued_at`, `expires_at`, `redeemed_at`,
    `revoked_at`, `replayed`). Its errors start with their code (`packages/db` maps them to
    `ExecutionTokenError`): `action_not_found` (unknown, another tenant's, or a key that is not
    a live agent key of the action's own agent), `token_already_issued`, `action_not_executable`
    (the message names the state), `kill_switch_active` (`LRW01`), `token_lifetime`, and the
    codes of `start_call`. A replay is answered before the kill switch is read.
  - A `dispatch` job of a delegated action is refused at commit (its transaction is refused
    earlier by the `QUEUED` event, with the message of S1); a `token_expiry` job of a managed
    action is refused at insert.
  - "Switch on" revokes the live (not redeemed, not yet revoked) tokens of its scope through a
    trigger on `kill_switches`, in the setter's transaction; an `api_key` switch covers the
    tokens that key asked for and those of actions it proposed. "Off" restores nothing.
  - A token row only ever gains `redeemed_at` or `revoked_at`, once each, also for the owner.
- S5b, `0053_token_expiry` (amendment of 3/12; no table change):
  - `expire_execution_token(p_action)` returns `expired`, `revoked`, `not_due` (the token is live
    on the database clock: nothing written, the job stays open and is handed out again after
    its lease) or `noop` (the execution is no longer `DISPATCHING`, or the token was redeemed).
    `expire_action(p_action)` returns `expired`, `not_due` or `noop` (decided otherwise,
    execution started, a token exists, or queued for a managed dispatch). Both: `SECURITY
DEFINER`, `levyrail_app` only, org from `app.org_id`, `action_not_found` for anything else.
    The worker calls them under its claim and closes the job in the same transaction
    (`runTokenExpiry`, `runActionExpiry` in `packages/db`); a worker claims both kinds by default.
  - `apply_action_event`, delegated: `DISPATCHING → UNKNOWN` only with source `token_expiry`,
    actor `system`, and an unredeemed token that is revoked (reason `token_revoked`) or expired
    on the database clock (reason `token_expired`); `DISPATCHING → SUCCEEDED | FAILED` is
    refused until the result report of S7. The expiry event has no evidence level and does not
    close the action.
  - `confirmed_executed`: reason `confirmed_executed`, `data.note` a string with at least one
    non-space character; the action closes at `self_reported`. Its hold is not touched: cost is
    settled by S6.
  - A revoked token is ended by its `token_expiry` job, which still runs at the token's
    `expires_at` (at most 600 s later).

### 7.2 Tests (new file `packages/db/test/execution-tokens.pg.test.ts`; worker tests in `apps/worker`)

1. Issue: one call writes the four things together; each missing precondition refuses and
   writes nothing (not delegated, not authorized, expired action, execution not `NOT_STARTED`,
   blocked budget, expired hold, human key, another agent's key).
2. One token ever: two concurrent issues with different idempotency keys → one row, the other
   `token_already_issued`; after `FAILED`, after `UNKNOWN` and after token expiry a new issue is
   still refused (after `FAILED`: tested in S7, the only path that ends a delegated execution
   `FAILED`).
3. Replay: the same idempotency key returns the same row and writes nothing (one event, one
   job, one cost event).
4. Lifetime: `expires_at` in the past, or more than 600 s ahead on the database clock, is
   refused even when the transaction began earlier.
5. Tenant: A cannot issue for B's action or with B's key, cannot read B's token rows; nobody
   reads `token_hash`; no direct insert, update or delete; functions revoked from `PUBLIC` and
   `levyrail_auth`.
6. Transitions: a delegated action never gets `QUEUED`, a `dispatch` job or a
   `publish_attempts` row; a forged `NOT_STARTED → DISPATCHING` event without a token row is
   refused; managed actions behave as before (LEV-002 suites unchanged).
7. Deferred constraint: a delegated `DISPATCHING` action without an open `token_expiry` job
   fails at commit.
8. Expiry: the worker's `token_expiry` job turns an unreported token into `UNKNOWN` once (two
   workers → one event); before `expires_at` it does nothing; the hold stays `PENDING` and
   counted.
9. `expire_action`: releases the hold exactly once; does nothing after a token was issued.
10. Operator: `confirmed_executed` only for a delegated `UNKNOWN` action, by a user of its org,
    with a note; refused for managed actions and for another org's user.
11. Kill switch (when S3 is on `main`): issue refused under each scope; "on" revokes live
    tokens of the scope; the race of §5.2 item 6 with token issue in place of the attempt.

## 8. S6 — usage and settlement (`cost_usage_paths`)

Source: ADR-004b §1–§3, ADR-007 §2.6, §5 items 9–10; `docs/lev-004/spec.md` §9.1 (the tests
still required for the beta). Brief 34 A2, second half. LEV-004c stays deferred: no provider is
called; `record_usage` for a `generate` operation is tested with fixtures only.

### 8.1 Schema

- `usage_records`: new `source` (`provider` | `self_reported`, default `provider`) and
  `amount_micros` (integer ≥ 0; set ⇔ `self_reported`); token counts nullable for
  `self_reported`. Uniqueness: `(provider, provider_request_id)` stays for `provider` rows;
  **`(org_id, provider, provider_request_id)` for `self_reported` rows**; one usage per
  operation stays for `generate`, up to 50 for `action`.
- Write paths (same rules as §6.1):
  - `record_usage(p_operation, p_provider_request_id, p_input_tokens, p_output_tokens)` —
    `generate`: usage row, metered entry priced from the operation's price version, overage,
    `PENDING → METERED`; the same id again is a no-op, with a `usage_mismatch` alert when the
    numbers differ;
  - `record_reported_usage(p_operation, p_items jsonb)` — `action`, called by the report (S7):
    one usage row and one metered entry per **new** item, `PENDING → METERED`; an item whose id
    the org already recorded is returned as `duplicate` and not counted; an empty list meters
    0; at most 50 items; amounts are integer strings in the operation's currency;
  - `record_provider_rejection`, `record_reconciliation`, `operator_settle_unknown` as
    ADR-004b §2–§3.
- Overage (both sources): metered above the reservation, exact comparison → the full amount
  metered, an `overage` entry for the exact difference, `over_estimate`, and the budget blocked
  (`blocked_reason = 'overage'`), in the same transaction.
- Evidence of `PENDING → METERED` for an `action` operation is the report row of the same
  transaction (S7); until S7 exists the event is refused for `action` operations outside tests
  run as the owner.

- Delivery and detail (amendment of 4/12): S6 ships as S6a `0054_cost_usage_paths` (the
  `usage_records` columns, `record_usage`, `record_reported_usage`, overage, the alert; tests
  1–4, 6, 7) and S6b (`record_provider_rejection`, `record_reconciliation`,
  `operator_settle_unknown`, issue #745 item 2; test 5). In S6a:
  - `record_usage` returns `metered`, `duplicate` (same id, same operation, same numbers) or
    `mismatch` (the id or the operation already has other usage: nothing changes but the
    alert). The price is exact: tokens × the tier of the **actual** input tokens, reduced to
    lowest terms. `record_reported_usage` returns one row per item (`recorded` | `duplicate`).
    Errors start with their code: `operation_not_found` (also the wrong kind of operation),
    `usage_invalid`, `hold_not_pending`. `packages/db` exports `recordUsage` and `UsageError`.
  - The `usage_mismatch` alert is a row of the new table `cost_alerts` (RLS, append-only, read
    by the tenant, written only by the write paths). An alert about a request id recorded for
    another operation does not say whose it is.
  - `record_reported_usage` is granted to no runtime role: its caller is the result report of
    S7, inside the database. `apply_cost_event` meters an `action` operation with reason
    `self_reported` when every metered entry it has belongs to a usage record of the same
    transaction (none for an empty report).
  - An `overage` entry written with the metering makes `apply_cost_event` set `over_estimate`
    (once, never cleared) and block the budget (`blocked_reason = 'overage'`). For reported
    usage the overage is one entry: the sum of the new items minus the hold.
  - Entries of both paths are stamped `occurred_at` on the database clock (issue #745 item 1).
  - The existing unique constraints of `usage_records` become partial unique indexes of the
    same names for `provider` rows.

- S6b, `0055_cost_settlement` (amendment of 4/12; no table change; tests in
  `packages/db/test/cost-settlement.pg.test.ts`):
  - `record_provider_rejection(p_operation, p_http_status, p_error_class)` — `generate` only;
    returns false when the hold is already released; `rejection_invalid` for a status outside
    400, 401, 403, 404, 413, 429 or a blank error class.
  - `operator_settle_unknown(p_operation, p_user, p_decision, p_note)` — `not_charged` or
    `charged_at_cap`, both kinds of operation; `p_user` is the signed-in user (from the
    session, never from the request body) and must belong to the operation's own org, else
    `operation_not_found`; `settle_invalid` for an unknown decision or a blank note.
  - `record_reconciliation(p_operation, p_amount_num, p_amount_den, p_level, p_source_ref)` —
    `generate` only, the amount reduced to lowest terms; granted to no runtime role (the only
    source is a provider's billing data; LEV-004c is deferred).
  - The reserve step floors the month's spent at 0: a credit (negative adjustment) never buys
    room above the limit (issue #745 item 2).
  - `packages/db` exports `recordProviderRejection`, `settleUnknown` and `SettlementError`.

### 8.2 Tests (new file `packages/db/test/cost-usage-paths.pg.test.ts`)

1. Once per id: the same provider request id recorded once; a differing duplicate raises the
   alert and changes nothing.
2. Self-reported, per org: A and B report the same `(provider, request id)` → both recorded;
   A reporting it twice (same report or a later action) → counted once, listed `duplicate`;
   B's answer never reveals whether A used the id.
3. Late usage: usage after the reservation's `expires_at` (hold `PENDING`) is metered normally.
4. Overage: metered above the hold → full metered entry, exact overage entry, budget blocked,
   the next reservation and the next `start_call` refused with `budget_blocked`; equal to the
   hold → no overage.
5. Unknown outcome: the hold stays `PENDING` and counted; only `operator_settle_unknown` with a
   user of the operation's org and a note settles it; a user of another org is refused.
6. Money: amounts with a decimal point, an exponent, a sign, or above the bigint range are
   refused; 51 items refused; the sum is exact.
7. Tenant and grants as §6.2 items 7 and 9, for every function of this slice.

## 9. S7 — result reports (`execution_reports`)

Source: ADR-007 §2.5, §2.8, §5 items 7–8, 12–13.

### 9.1 Schema

- `execution_reports` (append-only; RLS; no INSERT for the runtime role): `id`, `org_id`,
  `action_id` (**unique**), `token_id` → `execution_tokens`, `api_key_id`, `outcome`
  (`succeeded` | `failed` | `unknown`), `external_action_id`, `cost_state` (`reported` |
  `unknown`), `late`, `idempotency_key`, `fingerprint` (hex SHA-256 of the canonical body),
  `reported_at` (database clock).
- `report_execution_result(p_action, p_token_id, p_token_hash, p_api_key, p_outcome,
p_external_action_id, p_cost jsonb, p_idempotency_key, p_fingerprint)` — `SECURITY DEFINER`,
  `levyrail_app` only, org from `app.org_id`, under the action lock, in the order of ADR-007
  §2.5: wrong action, agent or token → no row and the same generic error as an unknown action;
  an existing report → stored answer (same key and fingerprint), `idempotency_key_mismatch`, or
  `result_already_reported`; otherwise the report row, `redeemed_at`, the execution event of
  the table in §2.5 (source `report`), the cost settlement through `record_reported_usage`
  (or nothing when the cost is unknown: the hold stays `PENDING`), and a `verify` job when the
  caller says the adapter has a plan.
- **Never closed by a kill switch.** It takes no switch lock.
- A late report (token expired or revoked) is stored with `late = true` and its cost recorded;
  the execution axis goes to, or stays, `UNKNOWN`.
- `evidence_level`: a report sets it to `self_reported` when no higher rule applies, through
  the guarded trigger path of 0024; a late report never raises it above `self_reported` and
  never moves the execution axis.

- As built, `0056_execution_reports` (amendment of 4/12):
  - `report_execution_result` takes a tenth argument `p_verify boolean DEFAULT false` (the
    route says whether the adapter has a verification plan; a `verify` job is queued only for a
    live `succeeded` report) and returns one row: `report_id`, `action_id`, `outcome`,
    `cost_state`, `usage_result` (per item: `provider`, `provider_request_id`, `status`),
    `late`, `reported_at`, `execution_status`, `replayed`. Errors: `action_not_found` (also a
    wrong agent, key, token id or hash), `result_already_reported`,
    `idempotency_key_mismatch`, `report_invalid` (outcome, key of 1–255 characters,
    fingerprint, external id, cost shape, more than 50 items), `usage_invalid` (an item).
  - `p_cost` is `{"state":"unknown"}` or `{"state":"reported","items":[{provider,
provider_request_id, amount_micros}]}`, the amount a decimal string of whole micro-units.
  - The table also keeps `usage_result` (what each item became) and `created_xact`. `late`
    and `reported_at` are computed by a trigger from the token and the database clock, whoever
    inserts; the token must be the action's own.
  - The execution event of a report is accepted by `apply_action_event` only with source
    `report`, actor `system` and the report row written in the same transaction; a late one
    moves `DISPATCHING` to `UNKNOWN` with reason `late_report`. When the expiry job already
    ended the execution `UNKNOWN`, the report writes no event and only sets `evidence_level`
    to `self_reported`.
  - A report whose hold is no longer `PENDING` (an operator settled it, §8.1) is stored; its
    items get status `unsettled`, nothing is metered, and a `cost_alerts` row of the new kind
    `unsettled_report` keeps the report id, the hold's status and the items for a person.
  - `operator_settle_unknown` now refuses, with `outcome_not_unknown`, an `action` operation
    whose execution is `DISPATCHING` (C4 review of #757): the outcome is not unknown while the
    token may still be used and reported.
  - Not changed: `UNKNOWN → SUCCEEDED` with source `reconcile` stays open to delegated actions
    (ADR-007 §2.4 item 1: an independent observation); LEV-013 binds it to the observation row.
  - `packages/db` exports `reportExecutionResult`, `ExecutionReportError` and
    `EXECUTION_REPORT_ERROR_CODES`.

### 9.2 Tests (new file `packages/db/test/execution-reports.pg.test.ts`)

1. Each row of the table of ADR-007 §2.5, with the events, the cost axis and `evidence_level`
   that result.
2. Idempotency: two identical reports at the same time → one row, one event, one settlement;
   same key and other body → `idempotency_key_mismatch`; another key →
   `result_already_reported`.
3. Wrong token: a token of another action of the same org, of another tenant, or with a wrong
   hash → the generic error; nothing written; the token stays unredeemed.
4. Late: after expiry a `succeeded` report leaves execution `UNKNOWN`, stores the report and
   meters its cost; `evidence_level` is `self_reported`.
5. Cost: `unknown` keeps the hold `PENDING` (never 0); `reported` with an empty list meters 0;
   above the hold blocks the budget (S6 item 4) and the report is still stored.
6. Kill switch on (when S3 is on `main`): the report is accepted.
7. Verification after a report: `VERIFIED` only with stored evidence and execution
   `SUCCEEDED` (0028); a `failed` or `unknown` report never reaches `VERIFIED`.
8. Tenant and grants as §6.2 items 7 and 9.
9. Added with the amendment: after a `failed` report a new issue is still
   `token_already_issued` (moved here from §7.2 item 2); an operator's settlement of a
   `DISPATCHING` action is `outcome_not_unknown`; a report after an operator's settlement is
   stored with an `unsettled_report` alert and meters nothing; `late` and `reported_at` cannot
   be stated by the writer.

## 10. After the slices

Routes (A5, after C3's frozen contract) must not regress two things C4 noted on #183: approving
a generic action answers its decision (never `500`), and cancelling one answers `200`. The
quota of ADR-005 §2.10 is taken in the savepoint of the action insert (#250).

## 11. The budget read (`readBudget`, added 4/12)

Source: ADR-007 §2.7; `docs/api-spec-v1.md` §4.4. No migration: one read of existing tables by
the runtime role under row-level security. The route is C3's (A5); this is the function it calls.

`readBudget(tx, currency?)` in `packages/db/src/cost/budget-read.ts`, inside `withOrg`: the org is
the session's, never an argument.

- **Which budget.** With `currency`: the budget of the org in that currency, or `not_found`.
  Without: the only budget of the org; none → `not_found`; more than one → `currency_required`.
- **One snapshot.** One SQL statement, with one wall-clock instant `t` taken in it. `t` names
  the UTC month (`period.start` inclusive, `period.end` exclusive) and decides which holds are
  live. Nothing is locked and nothing is written.
- **The same arithmetic as the reserve step** (`check_reservation_start`, 0050), so the answer
  never disagrees with what a propose would be allowed:
  - `spent`: the entries of the operations reserved on this budget whose `occurred_at` is in the
    month; per operation the `reconciled` entries replace the `metered` ones; `adjustment`
    entries are added; `overage` entries are annotations and are not added. The sum is exact
    (a rational), floored at 0 (a net credit buys no room above the limit, as in 0055), then
    rounded **up** to a whole micro-unit.
  - `held`: every `PENDING` reservation, and every `RESERVED` one that has not expired at `t`.
  - `available = limit − held − spent`, rounded **down** (so: `limit − held − ⌈spent⌉`); it is
    negative after an overage.
  - `blocked_reason`: the column, null when the budget is not blocked.
- Amounts are `bigint` micro-units (rule 1); the route prints them as integer strings.

Tests (`packages/db/test/budget-read.pg.test.ts`, real PostgreSQL, two tenants, a second
currency): an empty budget; holds live, expired, pending and released; a fractional spend
rounded up and the available amount rounded down; reconciled replacing metered; an entry of
another month and an `overage` entry not counted; a blocked budget with a negative available
amount; `currency_required` and `not_found`; a tenant never reads another tenant's budget, also
by naming its currency; the answer agrees with the reserve step (a hold of `available` fits,
one more micro-unit does not); the session time zone does not move the month.
