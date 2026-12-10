# ADR-015 — Who may write verification evidence

- Status: **Accepted** (coordinator for the founder, 10/12/2026, issue #278 comment 7594139434:
  option (b), everything merged before 16/12; design agreed by C4 in 7594548803)
- Date: 2026-12-10
- Ticket: LEV-013 · issue #689 (part B of #236) · hard rules 2, 3 and 6
- Amends: ADR-001 §8 and ADR-001a (who stores the evidence of a verification), ADR-005a §2.4 and
  ADR-003 "Checks before the first customer" check 1 (one more group role, one more login),
  LEV-005 spec §1.3 and §1.5 (the worker's `DATABASE_URL` is no longer the API's)
- Owner of the code that follows: the migrations and `packages/db` are C1's; the migrate job, the
  start-up check of the roles, `render.yaml` and the runbook are C2's

## 1. Context

Hard rule 6: VERIFIED needs stored evidence from an independent read. The database already
decides the status from the stored rows (`check_verification_event`, migrations 0015, 0034) and
refuses evidence older than the execution it speaks of (0048, part A of #236).

What it does not decide is **who stored the rows**. The API and the worker share one runtime
role, `levyrail_app`. That role has INSERT on `verification_results` and on `action_events`, and
may call `claim_jobs`. A session that can run SQL as `levyrail_app` (an injection in any tenant
route) can therefore, for an action of the org it is scoped to, after the execution succeeded:
claim the verify job, insert rows that say `pass`, and insert the verification event that cites
them. Every database rule holds and the receipt says VERIFIED. "From an independent read" is
then a property of the worker's code only.

It is not reachable through the HTTP API by itself. It is the same threat model as ADR-005a: the
database is the last line of defence.

## 2. Decision

1. **One function writes a verification.**
   `record_verification(p_job uuid, p_claim uuid, p_checks jsonb, p_now timestamptz) RETURNS text`,
   `SECURITY DEFINER`, `search_path` pinned, one transaction of the caller:
   - `assert_job_claim` for a job of kind `verify`; the org and the action are **read from the
     job row**, never taken as parameters;
   - locks the action and requires its execution to be `SUCCEEDED`;
   - applies the rule "one provider object verifies one action per org" (F1 spec §4a.3), which
     moves from `settleConnectorObjects` in TypeScript into the function;
   - inserts one `verification_results` row per element of `p_checks`
     (`{check, result, address_class?, evidence, checked_at}`), all with this job's id;
   - concludes `VERIFIED`, `FAILED` or `UNKNOWN` from the rows and the action's plan, writes the
     verification event citing exactly those rows, and ends the job (`finish_job`);
   - returns the conclusion. A claim that is no longer live raises as today and writes nothing.

   The deferred rule `check_verification_event` is unchanged and still decides again from the
   stored rows at commit: no evidence, or evidence that does not support the status, is refused.
   After migration B the function is the only writer.

2. **A group role for the worker, `levyrail_worker`**: `NOLOGIN NOSUPERUSER NOBYPASSRLS`, created
   by a migration, **a member of `levyrail_app`** (it inherits every tenant privilege and every
   row-level-security policy, so the worker keeps one pool), plus `EXECUTE` on
   `record_verification`. `levyrail_app` cannot execute the function.
3. **`levyrail_app` loses the two direct ways in:**
   - `REVOKE INSERT ON verification_results FROM levyrail_app` (no other role gains it);
   - a `BEFORE INSERT` trigger on `action_events` refuses a row of axis `verification` unless
     `current_user` is the owner of `record_verification`, that is, unless the insert is made
     from inside a `SECURITY DEFINER` function of the owner. The trigger function itself is
     `SECURITY INVOKER`, so that `current_user` is the inserting role. It trusts no setting: a
     custom setting can be set by any role.
4. **Deploy roles.** Next to `levyrail_runtime` (the API) there is `levyrail_worker_runtime`:
   `LOGIN NOINHERIT`, member of `levyrail_worker` only, `SET role = 'levyrail_worker'`, the same
   transaction limits. The worker's `DATABASE_URL` is that login. `levyrail_runtime` is **not** a
   member of `levyrail_worker`. The migrate job creates the login from
   `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD`, as it does for `levyrail_auth_runtime`.
   In `development` and in tests, where one superuser URL is used, the worker's pool sets
   `SET ROLE levyrail_worker` and the API's `SET ROLE levyrail_app`.
5. **Checks** (ADR-003 check 1 and the migrate job's post-conditions gain):
   - `pg_has_role('<the API's login>', 'levyrail_worker', 'MEMBER')` is false, and the worker's
     login is a member of `levyrail_worker` and of nothing that is not reached through it;
   - `has_function_privilege` on `record_verification` is true for `levyrail_worker` and false
     for `levyrail_app` and `levyrail_auth`;
   - `levyrail_app` has no INSERT on `verification_results`.
6. **Existing rules that name the role.** A rule that asks "is this an app session" by the name
   `levyrail_app` (for example `check_insert_visible`, 0019 and 0031) must give the same answer
   for `levyrail_worker`. The migration that creates the role reviews each of them and asks by
   membership (`pg_has_role(current_user, 'levyrail_app', 'MEMBER')`) where the name alone was
   asked.

## 3. What this does and does not protect

- **Does:** SQL as `levyrail_app` can no longer make an action VERIFIED, FAILED or UNKNOWN, nor
  store a row that a later verification could cite. A verification on a receipt was written by a
  connection that logged in as the worker.
- **Does not:** a compromised worker can still write false evidence: the function stores what it
  is given. The worker holds the site credentials and makes the external calls; it is the
  trusted reader by construction (ADR-001 §8). Nor does it stop `levyrail_app` from claiming a
  verify job and letting its lease expire, which delays a verification and is visible in
  `job_events`; closing `claim_jobs` by kind is left for after the beta.
- **Unchanged:** what counts as evidence, the plan of an action, the mismatch alerts, the receipt.
  No API, no contract and no receipt field changes.

## 4. Order of the work

1. **Migration A (0105 or the next free number):** `record_verification`, executable by
   `levyrail_app` for now; `recordVerification` in `packages/db` calls it and keeps its
   signature, so the worker does not change. No merged test changes. No behaviour changes.
2. **Migration B:** the role, the revoke, the trigger, the membership review of §2.6, and the
   move of `EXECUTE` to `levyrail_worker`. Merged tests whose set-up inserts evidence or
   verification events directly as `levyrail_app` change their set-up only (rule 9: one list to
   C4, commits of their own). From this migration on, a worker that still connects as
   `levyrail_app` cannot record a verification: its verify jobs fail and the actions stay unverified until
   the worker connects as `levyrail_worker`; nothing is sent twice (a verify job makes
   read-only calls).
3. **Deploy (C2 and the founder), in the same deploy as migration B:** the migrate job creates
   `levyrail_worker_runtime`; the founder sets `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD` on the
   migrate job and the worker's `DATABASE_URL`; the runbook gains the steps. Migration B is
   merged only when this PR is ready, so that `main` is always deployable in one step.

## 5. Tests that must exist

1. As `levyrail_app`, two tenants: INSERT into `verification_results` → permission denied; a
   verification event → refused, with and without any custom setting set first;
   `record_verification` → permission denied.
2. As `levyrail_worker`: a claimed verify job records VERIFIED, FAILED and UNKNOWN with the
   rows cited; a lost claim, an execution that is not `SUCCEEDED`, a job of another kind, and a
   job of another org's action write nothing.
3. An object already used as evidence by another action of the same org turns a `pass` into a
   `fail` with `object_reused`; the same object in another org does not.
4. Empty `p_checks`, or checks that do not cover the plan, give UNKNOWN, never VERIFIED.
5. Migrate job: the API's login is not a member of `levyrail_worker`; the worker's login is; the
   privileges of §2.5 hold on a database built by the job.
6. Every tenant test of the worker still passes with its pool as `levyrail_worker`.
