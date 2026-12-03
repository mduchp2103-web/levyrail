# LEV-006 — auth housekeeping (ADR-005 §2.8, issue #191 item 12)

Status: spec for migration **0049** and one worker tick. Owner: C1. Gate: C4 (`core`; it deletes
data, so nothing here is reversible).

## 1. What is deleted, and when

One function, `auth_housekeeping()`, is the **only** delete path on four tables. `t` is the
database clock (`clock_timestamp()`), read once per call.

| Table                | A row goes when                                                     |
| -------------------- | ------------------------------------------------------------------- |
| `magic_link_tokens`  | `expires_at < t − 24 hours`                                         |
| `rate_limit_buckets` | `window_start + window_seconds seconds < t − 1 day`                 |
| `sessions`           | `least(expires_at, coalesce(revoked_at, expires_at)) < t − 90 days` |
| `auth_events`        | `occurred_at < t − 90 days`                                         |

Nothing else is touched: action events, approvals, receipts, cost rows, `kill_switches`, `people`,
`users` and `api_keys` follow the ledger rules (hard rule 3), not this.

Why no current behaviour changes (checked on `main` at `48c5b8f`):

- No foreign key references any of the four tables, and no function reads `auth_events`.
- The account lock is read from `kill_switches` (0042, 0043, 0045), never from `auth_events`.
- `create_magic_link` counts tokens by `created_at` over at most 24 hours, and a token expires at
  most 1 hour after it was made: a token past `expires_at + 24 h` is outside every count.
- `resolve_session` looks up one id: a deleted session answers like an ended one (401).
- `rate_limit_hit` reads only the current window, and no window is longer than a day.

A day here is 24 hours and 90 days are 2160 hours, in every session: the SQL writes the limits
in hours, because an interval in days follows the time zone of the session, which the caller
sets.

## 2. The function

- `auth_housekeeping() RETURNS TABLE (magic_link_tokens bigint, rate_limit_buckets bigint,
sessions bigint, auth_events bigint)` — the number of rows deleted from each table, nothing else
  (no tenant, no address).
- **No parameter.** Issue #191 wrote `auth_housekeeping(now)`; a clock chosen by the caller would
  let any holder of EXECUTE delete every row. Times come from the database clock (house rule since
  0027).
- `SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp`, schema-qualified names;
  `REVOKE ALL … FROM PUBLIC`; `GRANT EXECUTE … TO levyrail_app` only (the worker's role). The auth
  and ops roles cannot run it. No role gains DELETE on any of the four tables.
- At most **10 000 rows per table per call** (oldest first), so one call holds its locks briefly;
  the next call takes the rest. Calls may run concurrently: rows locked by another call are
  skipped (`FOR UPDATE SKIP LOCKED`), never waited for.
- It is global by design (operator maintenance, no tenant setting): the retention is the same for
  every org, and the function returns counts only.

## 3. `auth_events` stays append-only

Today `reject_append_only_change()` refuses every UPDATE, DELETE and TRUNCATE on `auth_events`,
for the owner too. Migration 0049 replaces only the row trigger of `auth_events` by
`auth_events_guard()`:

- UPDATE: refused, as today (same error class and message shape).
- DELETE: refused unless `OLD.occurred_at < clock_timestamp() − 90 days`.
- TRUNCATE: the statement trigger is unchanged (refused).

The rule is in the data, not in a setting a session could switch: an event younger than 90 days
cannot be deleted by anyone, the function and the owner included. The runtime roles still have no
DELETE privilege, so for them the function is the only path. `sessions` has no DELETE trigger
today (0030 says its rows go by this function only) and gets none; `magic_link_tokens` and
`rate_limit_buckets` have no triggers.

## 4. TypeScript and the worker

- `packages/db/src/api/housekeeping.ts`: `authHousekeeping(db): Promise<{ magicLinkTokens: number;
rateLimitBuckets: number; sessions: number; authEvents: number }>`.
- Worker (second PR, after the migration is merged): `runLoop` calls it at start-up and then at
  most once per hour, single flight, with the heartbeat's bounded wait
  (`apps/worker/src/loop.ts`). A failure is logged with its kind and never stops or delays the
  job loop; the next hour tries again. No retry storm: one attempt per interval. The log line
  carries the four counts only.

## 5. Tests

`packages/db/test/auth-housekeeping.pg.test.ts`, real PostgreSQL, as the runtime role unless
said; tenants A and B (two sites each) with rows of the same ages in both.

1. Per table, rows one second inside and one second past the limit, in A and in B: only the past
   ones go, in both tenants; the counts returned equal the rows gone.
2. A session revoked long before its expiry counts from `revoked_at`; a session revoked after its
   expiry counts from `expires_at`.
3. Refused: `levyrail_auth` and `levyrail_ops` running the function; `levyrail_app` running
   `DELETE` on each of the four tables directly.
4. `auth_events` as the owner: UPDATE refused; DELETE of an event younger than 90 days refused;
   TRUNCATE refused.
5. The batch limit: 10 001 old buckets → 10 000 go, the second call takes the last one.
6. Concurrent calls delete each row once (sum of counts = rows gone); a call does not wait
   for a row another transaction holds (checked under a lock timeout), it skips it.
   A session in a time zone whose rules shift the calendar day deletes nothing younger than the
   limits, by the function or by the owner's own DELETE.
7. Behaviour kept, shown on the rows the readers use: ten tokens of one address made in the last
   24 hours (what `create_magic_link` counts) are all still there; a live session is still
   there; the current rate-limit window keeps its count.
8. Nothing else moves: row counts of `organizations`, `users`, `people`, `api_keys`,
   `kill_switches` and `agents` are the same before and after.

Worker PR: a fake clock drives the tick — called at start, not again within the hour, again
after it; a throwing call is logged and the job loop goes on (two tenants' jobs still run).

## 6. Not in this slice

- `purge_expired_idempotency` (0011) is still called by nobody; wiring it is a separate issue.
- `org_daily_usage` has no retention rule in ADR-005; nothing deletes it.
