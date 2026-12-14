# Runbook: releasing migration 0112 (ADR-004c §2.4)

For whoever runs the migrate service. It adds one rule to the usual deploy order (migrate, then api, worker, web; _Deploy a specific
commit_ every time, never Blueprint Sync). Everything else about running the migrate service (Resume, one Trigger Run, the three
log lines, Suspend) is in docs/runbook/founder-migrate-steps.md.

## Why 0112 is special

`0112_budget_spent_months` fills the new running-total table and adds its trigger. Before any change it takes four table locks, each
with `NOWAIT`, retrying up to 100 times (about 10 seconds): `organizations`, `budgets`, `cost_reservations` and `cost_entries`. It
never waits on a lock it does not hold, so it cannot make a writer a deadlock victim.

The migrator runs **every pending migration in one transaction**. If earlier migrations of the same run still hold locks on those
tables, a writer that waits on them waits until the run ends, and 0112 keeps finding the tables busy. Rerunning the same run cannot
succeed then. The rule below applies to the release that first crosses 0112: a later run that starts at 0112 or after has no earlier
migration in front of it.

## Rule

If any migration **numbered below 0112** is pending, release those first and 0112 after them, in two runs:

1. **Find out whether any is pending.** The log line `migrated: last migration …` prints a hash, not a number, so use the commit
   instead: take the commit last deployed on `levyrail-migrate` (the one recorded for the previous run) and check that its tree
   contains `packages/db/drizzle/0111_admin_role_checks.sql` (`git ls-tree <commit> packages/db/drizzle/ | grep 0111`). If it does,
   nothing below 0112 is pending: go to step 3. If you cannot tell, ask on #278 before running anything.
2. **First run, below 0112.** Resume `levyrail-migrate` → _Deploy a specific commit_ with
   `784f33479efa71f69dfcb7dfecac679ac04909b4` (the last commit of `main` before 0112; its newest
   migration is 0111) → _Trigger Run_ **once** → wait for green and chase the three log lines as usual → _Suspend_. **Do not start
   step 3 until this run is green.**
3. **Second run, 0112 and later.** Resume `levyrail-migrate` → _Deploy a specific commit_ with the release commit → _Trigger Run_
   **once** → wait for green and the three log lines → _Suspend_. Without step 2's migrations in front of it, 0112 runs first in this
   run.
4. Continue with api, worker and web as usual. The API of the new build answers `/ready` 503 `schema` until the migration has run,
   which is why migrate always goes first; `/ready` answering 200 after the deploy is the proof.

## If a run fails

The migrate job prints only fixed messages. A failure inside 0112 (the cost tables stayed busy for 100 tries, or a stored cost entry
has no reservation) therefore shows as `migration job stopped: unexpected error (details withheld)`, and that line alone does not
say which. As in the table of docs/runbook/founder-migrate-steps.md: **stop, do not rerun, post the log lines on #278** (no secret
is in them). The whole run rolled back, so nothing changed; the reason is read from the database side by C1 or C2, and only then is
the next step decided (a rerun in a quieter minute, or the two-run split above).

## Check afterwards

As the operator role, `select count(*) from budget_month_spent_drift()` must be 0 (ADR-004c §2.4). A non-zero count is an incident,
and no code repairs it automatically. (The ops snapshot will count it as `budget_spent_drift` when ADR-004c's later step ships; it
does not yet.)
