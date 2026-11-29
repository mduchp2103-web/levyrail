# LEV-012 — Delegated mode: schema slices and their tests (spec)

- Ticket: LEV-012 (with LEV-009 kill switch, LEV-013 verifiers, LEV-004 cost write paths)
- Owner: C1 Core · Gate: Codex (`core`)
- Source: ADR-006, ADR-007, ADR-008 (each lists its acceptance tests in its §5); Brief 34 A1–A6
- Rule 8: this file is merged before any code of the slices below.

## 1. Why the migration is split

Brief 34 names "migration 0024" (schema for ADR-006/007/008) and "0025" (cost write paths). One
migration for three ADRs is far above the limit of rule 11 (~400 hand-written lines per PR), and
it would put four concerns under one review. The work is therefore cut into **five migrations,
one PR each**, in dependency order. The numbers shift by the split; a `need-migration` issue
from C2 takes the next free number when it arrives and goes first (Brief 34 A3).

| Slice | Migration (expected)    | Content                                                                                                                                                                                                       | ADR                            |
| ----- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| S1    | `0024_generic_actions`  | `actions.type` by format; `target_kind`; nullable CMS columns with the shape check; `execution_mode`; `evidence_level` with its trigger and the fill of existing rows; `verification_results.check` by format | ADR-006 §6, ADR-007 §2.1, §2.8 |
| S2    | `0025_policies`         | `policies`; `actions.policy_version`, `policy_decision`; evidence rules for `AUTHORIZED` / `DENIED`; scopes `policies:write`, `kill_switch:write`                                                             | ADR-008 §2.1–§2.4              |
| S3    | `0026_kill_switches`    | `kill_switches`, its functions and locks; `actions.api_key_id`; the checks in `claim_jobs` and on attempt insert                                                                                              | ADR-008 §2.5                   |
| S4    | `0027_execution_tokens` | `execution_tokens`, `execution_reports`; job kinds `token_expiry`, `expire`; the delegated transitions and the deferred constraint; the switch check on token insert                                          | ADR-007 §2.3–§2.5              |
| S5    | `0028_cost_write_paths` | the six `SECURITY DEFINER` write paths of ADR-004b §2; `kind = 'action'` operations; self-reported usage; exact spent in the reserve step                                                                     | ADR-004b §2, ADR-007 §2.6      |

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
  axis arrive with S4, which extends the rule to "a report row exists".)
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

Fail closed until S4 (independent review of S1):

- `apply_action_event` lets execution leave `NOT_STARTED` only for a `cms_post` action. A
  `generic` action therefore cannot be queued or dispatched by any path; S4 adds the delegated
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
- **Version assigned by the database.** A `BEFORE INSERT` trigger takes
  `pg_advisory_xact_lock` on the org, sets `version = coalesce(max(version), 0) + 1` for that
  org and `created_at = now()`; a version supplied by the caller is ignored.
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
- `check_action_event_evidence` (deferred, at commit), replacing the `AUTHORIZED` rule of
  ADR-001a §1:
  - `→ AUTHORIZED` with `source = 'policy'`: the action's `policy_decision` is `ALLOW`, the
    actor is `system`, and it is the action's first authorization event;
  - `→ AUTHORIZED` with any other source: an `approve` row on the action's snapshot hash
    (as today) **and** `policy_decision = 'REQUIRE_APPROVAL'`;
  - `→ DENIED`: `source = 'policy'` and `policy_decision = 'DENY'`.
- `check_approval`: refuses an approval row for an action whose `policy_decision` is not
  `REQUIRE_APPROVAL`.
- `api_keys_scopes_known` gains `policies:write` and `kill_switch:write`;
  `api_keys_decide_needs_user` is extended so that both need `user_id`, like
  `approvals:decide`.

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
9. Scopes: a key with `policies:write` or `kill_switch:write` and no user is refused; an agent
   key cannot hold them.

## 5. S3 — kill switch (`0026_kill_switches`)

Source: ADR-008 §2.5, §5 items 8–11. This slice gives the switch, its audit trail and the stop
of **managed dispatch**. Refusing propose is route code (A6). Refusing and revoking execution
tokens arrives with their table in S4, which extends the same functions and locks.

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
- **Locks.** `set_*` takes `pg_advisory_xact_lock` exclusively (global key for `global`; the
  org key for `org` and `api_key`). A guarded insert takes the global key, then the org key,
  both **shared**, before it reads the switches. So once "on" has committed, no guarded insert
  that read "off" is still uncommitted.
- `actions.api_key_id` (nullable, → `api_keys`, same org, immutable): the key that proposed
  the action, set from the credential by the propose code (A5/A6). Null on older rows, which
  only the `org` and `global` scopes cover.
- Managed dispatch:
  - `check_publish_attempt` (insert of an attempt row) takes the shared locks and raises
    `kill_switch_active` (SQLSTATE `LRK01`) when the action's org, its `api_key_id` or the
    system is covered: **no attempt row, so no write** (the attempt is always committed before
    the CMS call, ADR-001 §6);
  - `claim_jobs` does not claim a `dispatch` job of a covered action. Its handling of expired
    leases is unchanged (an attempt that was already made still goes to reconciliation);
  - the worker treats `LRK01` as "paused": it writes nothing and lets the claim lapse. With no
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
   attempt insert for a covered action fails with `LRK01` and leaves no row; after "off" the
   job is claimed and the attempt is accepted.
6. Race (real PostgreSQL, two connections): an attempt insert holding the shared lock makes
   "switch on" wait; after both commit, the attempt exists and was committed first. "Switch on"
   holding the exclusive lock makes the attempt insert wait and then fail. Never: "on" committed
   before an attempt that read "off".
7. Lease expiry under a switch: a dispatch job whose attempt exists and whose lease expires
   still becomes `UNKNOWN` with a `reconcile` job (rule 5 is not suspended by the switch).
8. Worker, real loop and fake CMS, two tenants: switch on for A → within one poll interval A's
   queued action is not published (write counter 0) while B's is; switch off → A's action is
   published once.
9. `actions.api_key_id`: another org's key refused; immutable; null accepted.

## 6. S4–S5

Each gets its section in this file (schema and tests, as §3) in a docs PR before its code. Their
acceptance tests are already fixed by the ADRs: ADR-007
§5 items 1–8, 12–16 (S4), 9–11 (S5); `docs/lev-004/spec.md` §9 without LEV-004c (S5).
