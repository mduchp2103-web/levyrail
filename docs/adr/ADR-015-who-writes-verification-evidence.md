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
route) can therefore, for an action of **any** org (the tenant scope is a session setting, and
such a session can set it), after the execution succeeded: claim the verify job, insert rows
that say `pass`, and insert the verification event that cites them. Every database rule holds
and the receipt says VERIFIED. "From an independent read" is then a property of the worker's
code only.

It is not reachable through the HTTP API by itself. It is the same threat model as ADR-005a: the
database is the last line of defence.

## 2. Decision

### 2.1 One function writes a verification

`record_verification(p_job uuid, p_claim uuid, p_checks jsonb, p_now timestamptz) RETURNS text`,
`SECURITY DEFINER`, `search_path` pinned, `REVOKE ALL … FROM PUBLIC`, in the caller's
transaction:

- `assert_job_claim` for a job of kind `verify`; the org and the action are **read from the job
  row**, never taken as parameters. `assert_job_claim` still asks `app_org_visible`, so the
  worker keeps calling inside `withOrg(job.orgId)` as today;
- the function runs as the owner, so row-level security does not apply inside it: **every read
  and write in it filters by the org of the job row explicitly** (the action, its plan, the
  connector evidence keys);
- locks the action and requires its execution to be `SUCCEEDED`;
- applies the rule "one provider object verifies one action per org" (F1 spec §4a.3), which
  moves from `settleConnectorObjects` in TypeScript into the function;
- `p_checks` is an array of `{check, result, address_class?, evidence, checked_at}`. An empty
  array raises `check_violation` before anything is written (today the same call fails at
  commit, because an event must cite at least one row);
- inserts one `verification_results` row per element, all with this job's id; concludes
  `VERIFIED`, `FAILED` or `UNKNOWN` from the rows and the action's plan (checks that do not
  cover the plan give UNKNOWN, never VERIFIED); writes the verification event citing exactly
  those rows; ends the job (`finish_job`);
- returns the conclusion. A claim that is no longer live raises as today and writes nothing;
- `p_now` stays the caller's, as for `assert_job_claim` and every other job function: it decides
  whether the lease is live and is the event's `occurred_at`. `recorded_at` of the rows and of
  the event is the database's (0048).

The deferred rule `check_verification_event` is unchanged and decides again from the stored
rows at commit. A later caller that needs the event's sequence number (the mismatch alert of
0073, not wired into the worker today) reads it in the same transaction.

### 2.2 A group role for the worker

`levyrail_worker`: `NOLOGIN NOSUPERUSER NOBYPASSRLS`, created by a migration.
`GRANT levyrail_app TO levyrail_worker WITH INHERIT TRUE`: it inherits every tenant privilege
and every row-level-security policy written `TO levyrail_app`, so the worker keeps one pool. Its
only privilege of its own is `EXECUTE` on `record_verification`. `levyrail_app` cannot execute
the function.

### 2.3 `levyrail_app` loses the two direct ways in

- `REVOKE INSERT ON verification_results FROM levyrail_app`; no other role gains it.
- A trigger on `action_events` refuses a row of axis `verification` unless `current_user` is the
  owner of `record_verification`:
  - the trigger function is `SECURITY INVOKER`, so `current_user` is the inserting role: the
    owner inside a `SECURITY DEFINER` function of the owner, `levyrail_app` or `levyrail_worker`
    in a direct insert;
  - it trusts no setting (any role can set a custom setting);
  - it pins `search_path = pg_catalog, public, pg_temp` and finds the owner through
    `'public.record_verification(uuid,uuid,jsonb,timestamptz)'::regprocedure` with
    schema-qualified catalogs, because it runs as the caller (the lesson of 0026);
  - it is a plain `BEFORE INSERT … FOR EACH ROW` trigger, never a deferred constraint trigger
    (at commit `current_user` is the session's role again), and its name sorts before every
    other trigger of the table (`action_events_0_verification_writer`).
- **Invariant, with a test:** the owner owns every `SECURITY DEFINER` function, so the trigger
  would accept a verification event from any of them. Today each of them inserts
  `action_events` with a constant axis, `execution` or `authorization`, and none inserts
  `verification_results`. A catalog test reads the source of every `SECURITY DEFINER` function
  and fails when one other than `record_verification` inserts into `verification_results`, or
  into `action_events` with anything but one of those two constants.

### 2.4 Deploy roles and start-up

- Next to `levyrail_runtime` (the API) there is `levyrail_worker_runtime`: `LOGIN NOINHERIT`,
  member of `levyrail_worker` only, `SET role = 'levyrail_worker'`, the same transaction limits.
  The worker's `DATABASE_URL` is that login. `levyrail_runtime` is **not** a member of
  `levyrail_worker`.
- The migrate job creates the login from `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD`, as it does for
  `levyrail_auth_runtime`. From migration B on the variable is required outside `development`;
  it must differ from the runtime password, the auth password and the owner's.
- Granting `levyrail_app` to the new group needs ADMIN OPTION on `levyrail_app` (PostgreSQL 16
  and later), which the owner has because its migration created the role (ADR-003 check 1).
- **Start-up, outside `development`:** the worker refuses to start unless its role in effect is
  a member of `levyrail_worker`; the API refuses to start when its login is one. Without this a
  worker left on the old login would read every verify job again on each lease and record
  nothing, silently.
- In `development` the worker's pool connects with `options=-c role=levyrail_worker`, as the
  API's auth pool does with `levyrail_auth`. Tests set the role per connection.

### 2.5 Checks

ADR-003 check 1, the migrate job's post-conditions and `infra/checks/rls-smoke.ts` gain:

- `pg_has_role('<the API's login>', 'levyrail_worker', 'MEMBER')` is false; the worker's login
  is a member of `levyrail_worker` and of nothing that is not reached through it;
- `levyrail_worker` cannot log in, owns nothing, has no setting, is a member of `levyrail_app`
  only, and holds no privilege of its own beyond `EXECUTE` on `record_verification`;
- `has_function_privilege` on `record_verification` is true for `levyrail_worker` and false for
  `levyrail_app`, `levyrail_auth` and PUBLIC;
- `levyrail_app` has no INSERT on `verification_results`.

### 2.6 Existing rules that name the role

Three rules ask "is this an app session" with `current_setting('role') = 'levyrail_app'`:
`check_insert_visible` (0019), `check_policy_own_org` and `check_action_policy_current` (0031).
They are `SECURITY DEFINER`, so they cannot ask `current_user`. Migration B makes them test
`current_setting('role') IN ('levyrail_app', 'levyrail_worker')`. Their second branch, by
`session_user`, is unchanged: membership is transitive, so it already covers the worker's
login. A test proves each refusal as `levyrail_worker`, under `SET ROLE` and under a real login.

`check_event_org_visible` (0026) and `guard_users_person` (0027) are `SECURITY INVOKER` and
compare `current_user` with the table's owner: they already hold for `levyrail_worker`.

### 2.7 The secrets of a site, a connector and a Slack installation are read by the worker only (accepted by the maintainer, 31/12/2026)

No route reads a site's WordPress credential, a connector's secret or a Slack installation's once it
is stored. The API's process also holds the key that opens them, so its role does not need the
right to read them. `levyrail_app` loses `EXECUTE` on `cms_site_secret_for`, both forms of
`connector_secret_for` and `slack_installation_secret_for`; `levyrail_worker` gets it by itself. Two
kinds stay readable by the API: the key a WooCommerce store sends back during its connect, which the
route checks before it stores it, and the signing secrets of webhook endpoints. The
other functions that only the worker calls follow in a second migration. The worker logs in as
`levyrail_worker` (§2.4) before the migration runs.

## 3. What this does and does not protect

- **Does:** SQL as `levyrail_app` can no longer write a verification event or an evidence row,
  for any org. A verification on a receipt was written by a connection whose role is the
  worker's.
- **Does not:**
  - it can still shape what the worker reads (the action's plan and check parameters, the site),
    exactly as it can through the API;
  - a compromised worker can still write false evidence: the function stores what it is given.
    The worker holds the site credentials and makes the external reads; it is the trusted reader
    by construction (ADR-001 §8);
  - `levyrail_app` may still call `claim_jobs` and `finish_job`: it can claim a verify job of
    any org and let the lease run out, or end a queued one. The action then stays
    `NOT_CHECKED`; nothing says VERIFIED. No event records it (only `jobs.claims` and the ops
    snapshot count). Closing `claim_jobs` and `finish_job` by kind is left for after the beta.
- **Unchanged:** what counts as evidence, the plan of an action, the mismatch alerts, the receipt.
  No API, no contract and no receipt field changes.

## 4. Order of the work

1. **Migration A (the next free number):** `record_verification`, executable by `levyrail_app`
   for now; `recordVerification` in `packages/db` calls it and keeps its signature, so the
   worker does not change. `infra/checks/rls-smoke.ts` gains the signature in its reviewed list
   (C2's file, a register line). No merged test changes. No behaviour changes.
2. **Migration B:** the role, the revoke, the trigger, the catalog test of §2.3, the three rules
   of §2.6, the move of `EXECUTE` to `levyrail_worker` (and of the rls-smoke line), the
   development role of the worker's pool, and the start-up check in `packages/db` (role guard).
   Merged tests whose set-up inserts evidence or verification events directly as `levyrail_app`
   change their set-up only (rule 9: one list to C4, commits of their own).
3. **Deploy PR (C2), merged before or together with migration B and shipped in the same
   deploy:** the migrate job creates and checks `levyrail_worker_runtime` and the group (§2.4,
   §2.5); `render.yaml` gains `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD`; the API's start-up check;
   the runbook gains the two steps for the founder (the password on the migrate job, the
   worker's `DATABASE_URL`).

Between migration B and the worker's new login, a worker on the old login cannot record a
verification: each verify job is read again and refused on every lease, writing nothing, until
the worker connects as `levyrail_worker`. Nothing is sent twice (a verify job makes read-only
calls; hard rule 5 holds). The start-up check of §2.4 turns that state into a worker that does
not start, which the deploy shows at once.

## 5. Rejected

- **A setting set inside the function and read by the trigger.** Any role can set it.
- **A role that owns only `record_verification`, for the trigger to compare with.** The function
  must write tables the owner owns, so that role would need the same privileges back; one more
  role to check on every deploy for no gain over the catalog test of §2.3.
- **Close `claim_jobs` and `finish_job` by kind now.** It changes the job functions every worker
  path uses, for a harm that never says VERIFIED (§3). After the beta.
- **A second pool in the worker, only for verification.** `levyrail_worker` inherits
  `levyrail_app`, so one pool is enough and no code path can pick the wrong one.

## 6. Effect on the hard rules

- Rule 2: the function takes the org from the job row and filters by it; nothing comes from the
  caller.
- Rule 3: rows, event and job end are one transaction, as before; events stay append-only.
- Rule 5: no external call is added or repeated with an effect; verify jobs only read.
- Rule 6: unchanged in meaning, and now enforced by privilege: the evidence a receipt cites was
  stored by the worker's role, and the status is still decided from the stored rows.

## 7. Tests that must exist

1. As `levyrail_app`, two tenants: INSERT into `verification_results` → permission denied; a
   verification event → refused, with and without a custom setting set first; `COPY` and
   `INSERT … SELECT` the same; `record_verification` → permission denied.
2. As `levyrail_worker`: a claimed verify job records VERIFIED, FAILED and UNKNOWN with the rows
   cited; a direct verification event is refused for it too; a lost claim, an execution that is
   not `SUCCEEDED`, a job of another kind, and a job of another org's action write nothing.
3. An object already used as evidence by another action of the same org turns a `pass` into a
   `fail` with `object_reused`; the same object in another org does not.
4. Empty `p_checks` raises and writes nothing; checks that do not cover the plan give UNKNOWN.
5. The catalog test of §2.3, and the three rules of §2.6 as `levyrail_worker`.
6. Migrate job: the API's login is not a member of `levyrail_worker`; the worker's login is; the
   checks of §2.5 hold on a database built by the job; a worker on the API's login does not
   start, and an API on the worker's login does not start.
7. Every tenant test of the worker still passes with its connections as `levyrail_worker`.
