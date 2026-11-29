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
  `verified` if verification is `VERIFIED`; else `observed` if execution is `SUCCEEDED` or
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

No route, adapter or worker change in S1. `packages/db/src` changes only where the nullable
columns force a type narrowing; behaviour is unchanged.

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
6. Tenant: a `generic` action is visible only to its org (two tenants, one without a parent
   org); a `generic` action referencing another org's `workflow_id` or agent is refused; RLS
   refuses an insert for another org.
7. One open per post still holds for `cms_post`; two open `generic` actions of one agent coexist.
8. `verification_results`: `http_check` accepted, `Http-Check` refused; append-only unchanged;
   a `VERIFIED` event citing only a passing `http_check` row is refused (0015's rule).
9. The whole existing suite of `packages/db`, `apps/api`, `apps/worker` and `tests/adversarial`
   passes with no test file changed.

## 4. S2–S5

Each gets its section in this file (schema and tests, as §3) in a docs PR before its code. Their
acceptance tests are already fixed by the ADRs: ADR-008 §5 items 1–7 (S2), 8–11 (S3); ADR-007
§5 items 1–8, 12–16 (S4), 9–11 (S5); `docs/lev-004/spec.md` §9 without LEV-004c (S5).
