# Runbook: releasing migration 0112 (ADR-004c §2.4)

For whoever runs the migrate service. It adds one rule to the usual deploy order (migrate, then api, worker, web; _Deploy a specific
commit_ every time, never Blueprint Sync). Everything else about running the migrate service is in
docs/runbook/founder-migrate-steps.md.

## Why 0112 is special

`0112_budget_spent_months` fills the new running-total table and adds its trigger. Before any change it takes four table locks, each
with `NOWAIT`, retrying up to 100 times (about 10 seconds): `organizations`, `budgets`, `cost_reservations` and `cost_entries`. It
never waits on a lock it does not hold, so it cannot make a writer a deadlock victim.

The migrator runs **every pending migration in one transaction**. If earlier migrations of the same run are still holding locks on
those tables, a writer that waits on them waits until the run ends, and 0112 keeps finding the tables busy. Retrying the same run
cannot succeed then.

## Rule

If any migration **numbered below 0112** is pending, release them first and 0112 on its own:

1. Read the last migration the database has: the migrate log line `migrated: last migration …` of the previous run, or ask C1. If it
   is 0111 or later, nothing is pending below 0112: go to step 4.
2. First run: _Deploy a specific commit_ on `levyrail-migrate` with a commit of `main` **before** the merge of 0112 (the first
   parent of the merge commit of the pull request that added it: `git rev-parse 98a045da^1`, the merge of #1379), then _Trigger Run_ once. Check the three log lines as usual.
3. Second run: _Deploy a specific commit_ with the release commit, _Trigger Run_ once. Only 0112 and later migrations are pending.
4. Continue with api, worker and web as usual. The API of the new build answers `/ready` 503 `schema` until the migration has
   run, which is why migrate always goes first; `/ready` answering 200 after the deploy is the proof.

## If the run fails with "the cost tables stayed busy"

The whole run rolled back and nothing changed, so it is safe to rerun.

- If earlier migrations were pending in that run, do the split above; do not just retry.
- Otherwise rerun once in a quieter minute. If it fails again, stop and post the log line on #278, without any secret in it.

After the run, `budget_spent_drift` in the ops snapshot must be 0 (ADR-004c §2.4): a non-zero count is an incident, and no code
repairs it automatically.
