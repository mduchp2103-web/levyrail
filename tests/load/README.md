# Local load test (LEV-018, E4)

Status: script ready.

## Target (BETA_SCOPE, LEV-018)

- p95 < 500 ms for **propose**, **token** and **result** at **50 requests/s for 10 minutes**.
- No double execution, cross-tenant read, exceeded budget or bypassed approval. The workload asserts the documented responses to a denied cross-tenant read and a duplicate token request.
- No unexpected HTTP errors. The separate quota scenario expects `429` at normal limits.

## Run the short smoke

With Node 24, pnpm and k6 installed, run from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm exec tsx tests/load/smoke.js
```

Set `K6_BIN` if k6 is outside `PATH`. The smoke starts two disposable instances of the contract mock, one with `ALLOW` and one requiring approval, and runs six workflows on each. It exercises token races, result replay, duplicate provider IDs and receipt reads. A third mock with a one-action quota checks the expected 429 and `Retry-After`. The mock models caller ownership in a single org. A two-org PostgreSQL fixture is needed for evidence of tenant isolation, budget and pool behavior.

## Run the full profile on a disposable local stack

1. Point `LEVYRAIL_BASE_URL` to a local stack on `http://127.0.0.1:PORT`. The entry point accepts this loopback origin (or, with `LOAD_TARGET=staging`, only the staging API: see below) and disables redirects (`maxRedirects: 0`). Use dedicated local data. Start the stack and verify `/ready` before the run.
2. Provision two orgs with two sites and two distinct agent keys each. Set `LOAD_A_AGENT_1`, `LOAD_A_AGENT_2`, `LOAD_B_AGENT_1`, `LOAD_B_AGENT_2`, `LOAD_A_HUMAN` and `LOAD_B_HUMAN` in the runner environment. The two human credentials stand for the operators in this synthetic run. Keep both out of agent configuration. In both orgs, allow `custom.load_fast` and require human approval for `custom.load_review`. Use only fixture actions and fresh USD budgets, with enough room for both completed spend and concurrent holds. Set the test stack's throughput limits for the profile in its local environment.
3. Run k6. Pick a fresh lowercase identifier for each run.

```sh
export LOAD_RUN_ID=local-a01
K6_NO_USAGE_REPORT=true k6 run tests/load/delegated.js
```

Set `LOAD_SMOKE=1` for the six-workflow PostgreSQL smoke before running the long profile. Use a fresh `LOAD_RUN_ID` for the long run.

The profile ramps for one minute, then schedules 577 workflows/minute for 10 minutes. Five baseline requests per workflow plus 10% approvals, 5% parallel token requests and 5% parallel reports yield approximately 50 HTTP requests/sec. Two actions in every 100 share a provider request ID in one org. Two percent of action reads check a preseeded fixture belonging to the other org. A token pair uses separate keys and must yield one token. A report pair reuses its key and must return the same result. All actions are delegated, their execution outcomes are synthetic and the load generates no real WordPress writes.

Each primary route requires p95 below 500 ms. A failed assertion, unexpected status, dropped iteration or unexpected HTTP failure fails the run. Check the `levyrail_workload_requests` count against the sustained iteration rate when recording results.

## Verify local PostgreSQL after the run

Use a read-only login or connection and the same two target org IDs. The audit assumes whole-unit metering and clean fixture budgets, as used in this profile. It checks issuance, terminal execution events, counted reports and usage, snapshot-bound approval, holds, budget totals and idle transactions.

```sh
psql "$DATABASE_URL" -v run_id="$LOAD_RUN_ID" \
  -v org_a="$LOAD_ORG_A" -v org_b="$LOAD_ORG_B" -f tests/load/audit.sql
```

Use the k6 foreign-fixture checks for HTTP visibility and inspect the local stack's `/ready` and logs after the run to confirm pool health. Record the SHA, local stack configuration, workload counters and SQL result. The contract mock smoke is a protocol check. Run the full profile and audit only on a disposable local stack.

## Limits on staging (founder decision, 30/11, #278, option a)

The separate staging run in `docs/BETA_SCOPE.md` is planned for 18–21 December and uses the staging switch: `LOAD_TARGET=staging` with `LEVYRAIL_BASE_URL=https://levyrail-api.onrender.com`, exactly (`tests/load/target.js`, #996). For that run, use C2's runbook (C7's area moved to C2) to raise the Free daily action quota (`LEVYRAIL_FREE_DAILY_ACTIONS`, ADR-005 §2.10) and the per-key and per-IP limits (§2.5) on staging only, through environment variables. Restore the normal limits immediately afterward and run the separate short scenario that expects `429` at those limits.

## Safety

- The script accepts a loopback origin by default, and the staging API only with `LOAD_TARGET=staging` and its exact origin. Every other origin is refused, and production has no switch: it is excluded from all load runs. `tests/critical/load-target.test.js` pins this guard in CI.
- For the separately authorized staging run, list the disposable test orgs in the report. Remove their data only through the LEV-010 operator script with the founder's approval.
- Put credentials in the runner environment and keep them out of the repository. CI does not run load tests (Brief 34c §6).
