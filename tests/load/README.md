# Load test plan (LEV-018, E4) — C4

Status: **plan only**. The k6 script comes when `POST /v1/actions/{id}/execution-token` and
`POST /v1/actions/{id}/result` exist (api-spec v1 §4.2, §4.3: `planned` on 30/11). Runs on
staging 18–21 Dec (`docs/BETA_SCOPE.md`).

## Target (BETA_SCOPE, LEV-018)

- p95 < 500 ms for **propose**, **token** and **result**, at **50 requests/s for 10 minutes**.
- None of the four failures afterwards: double execution, data leaking between tenants, a
  budget exceeded, an approval bypassed.
- No error other than the expected `429` of the scenario that tests the limits.

## Shape

One delegated workflow per virtual user, the way a customer's agent runs it:

1. `POST /v1/actions` (propose, delegated, `Idempotency-Key`, estimate `"0"`–`"5000"` micros).
2. Decision: a policy `ALLOW` for most actions; 10 % go through a human approve
   (`POST /v1/approvals/{id}/decision`) so the approval path is measured too.
3. `POST /v1/actions/{id}/execution-token` (a 5 % share is sent twice at once, with two keys).
4. `POST /v1/actions/{id}/result` with a reported cost and a `provider_request_id`
   (a 5 % share is reported twice at once; 2 % reuse a `provider_request_id` across two
   actions of one org).
5. `GET /v1/actions/{id}` and the receipt.

The request rate is a constant-arrival-rate executor at 50 req/s summed over steps 1–5, plus a
ramp of 1 minute. Two tenants at least, each with two sites and two agent keys; every request
carries the key of its own tenant. 2 % of reads use the other tenant's action id on purpose.

Nothing in the run writes to a real WordPress: only delegated actions (the customer executes),
so no external call is made by Levyrail.

## Limits on staging (decision needed before 18 Dec)

30 000 requests in 10 minutes cross the Free limits on purpose: 100 actions per org per UTC
day (`LEVYRAIL_FREE_DAILY_ACTIONS`, ADR-005 §2.10) and the per-key and per-IP rate limits
(§2.5). Options:

- (a) Raise the limits **on staging only**, through environment variables (C7), for the time of
  the run, then set them back; plus one separate short scenario that checks `429` still comes
  at the normal limits.
- (b) Spread the load over many test orgs and keys so no limit is reached.

C4 proposes (a): it measures one tenant under real pressure (the row locks of quota and budget
are the interesting part). The question goes into the founder issue before 18 Dec.

## Checks after the run (SQL on staging, read only)

- Every action has at most one execution token row, at most one execution event to a final
  state, and at most one report counted (`provider_request_id` once per org).
- Per org: spent + held ≤ limit for every budget; no hold left `RESERVED` for an action that
  ended.
- No read of tenant B's action by tenant A returned anything but the generic `404`
  (counted in k6 as a check, and cross-checked in the access log).
- Every action that got a token has a recorded approval or a stored `ALLOW` decision.
- `pg_stat_activity`: no connection left idle in transaction; pool not exhausted
  (`/ready` stays 200).

## Safety

- Staging only, never production. Test orgs are created for the run and listed in the report;
  their data is removed only by the operator script of LEV-010, with the founder's approval.
- Keys come from the environment of the k6 runner, never from the repository.
- CI does not run the load test (Actions minutes, Brief 34c §6).
