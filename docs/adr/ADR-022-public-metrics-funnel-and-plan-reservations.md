# ADR-022 — Public numbers, the sign-up funnel and "reserve a place"

- Status: **Proposed** (wave 2, grant and first-customer work)
- Date: 2026-12-14
- Ticket: wave 2 · hard rules 2, 6, 7, 8, 10 and 16
- Agreed so far, on issue #278:
  - the work and its owners, coordinator 7671336304 (item 3) and 7676453405;
  - the interface, C2 7679024975, and its review by C4 (7679385321): S1–S4 and two nits, all
    accepted and written below;
  - an independent Sonnet review of the first draft (14/12) changed §2.3 (snapshots), §2.2
    (reservations are not public), §2.7 (hardening) and §4 (consent, limits, retention).
- Amends: ADR-016 §2.6 (§2.8 below): public plain counts are allowed, a rate is not. It adds an
  unauthenticated write route, a table of personal data, a table of daily snapshots and a flag on
  `organizations`, which is why it is an ADR (rule 8). The PR adds a one-line "see ADR-022" note
  under ADR-016 §2.6.
- Amends ADR-015 §2.5: `levyrail_worker`'s own privileges become `EXECUTE` on `record_verification`
  **and** on `take_public_metrics_snapshot`. PR 2c updates the reviewed list in
  `apps/migrate/src/privileges.ts` and `config.ts` (`workerGroupProblems`) and the `own` assertion
  of `packages/db/test/worker-role.pg.test.ts`: a named edit of a merged test that C4 approves with
  the gate of this ADR (rule 9, §4f). C2 adds `public_metrics()` and `reserve_plan(<signature>)` to
  `DEFINER_CALLABLE_REVIEWED` in `infra/checks/rls-smoke.ts` before 3a and 3b are deployed.
- Owners of the code that follows:
  - C1: the migrations, the functions, the daily snapshot job and their tests (§5 items 1–9, 12).
  - C3: the contract and the spec (`PublicMetricsResponse`, `PlanReservationRequest`, spec §6.6c).
  - C2: the two public routes (§5 item 10), the operator scripts and their runbook (§5 item 11),
    the operator login of the funnel group (§2.7) and the `rls-smoke` list (below).
  - C8: the page and the form (`apps/web`).
  - C6 (with the founder's approval): the privacy text and the consent wording ids (§4).
- Gate: this ADR is a `core` PR; C4 reviews it. Status flips to Accepted only on "[C4] No blocking
  findings at <SHA>".

## 1. Context

Levyrail wants to show real numbers in public (for a grant application and for a first customer who
asks "does it work for anyone"), to learn where new people stop (sign-up, first action, first
receipt) and to find out who would pay before it charges anyone. All three touch things that are
easy to get wrong:

- A bare "N verified actions" reads as "everything Levyrail did was verified" (rule 6 in spirit).
- With few customers, a number that moves every few minutes lets a reader see when one customer's
  action finished.
- A pre-account form stores an e-mail address with no account around it, so no tenant rule protects
  it; it needs its own rules and its own erasure path.

None of this changes a receipt, an approval or a cost.

## 2. Decision: the public numbers

### 2.1 The route and the functions

`GET /public/metrics`: no credential, like `GET /public/receipts/{public_id}`. It returns one JSON
object read by **one database function**, `public_metrics()` (SECURITY DEFINER, no argument,
returns one row, EXECUTE for the app role). The route only serialises the row. A number never comes
from a file, from the web build or from a hand-edited constant.

The numbers are a **daily snapshot** (§2.3):

- `public_metrics_compute(p_as_of timestamptz)` computes the numbers of §2.2. It is owner-only (no
  grant to anyone), has no side effects and is what the tests call for any day. The "null until the
  table exists" branches of §2.2 need `LANGUAGE plpgsql` (C1: a `sql` body is checked against its
  tables at creation).
- `take_public_metrics_snapshot(p_as_of timestamptz)` checks the day and stores the result of
  `public_metrics_compute` as one row in `public_metrics_snapshots` (global table, primary key
  `as_of timestamptz`, `INSERT … ON CONFLICT DO NOTHING`, so a day has one row and a rerun changes
  nothing). `p_as_of` must equal `date_trunc('day', now(), 'UTC')` (PostgreSQL 14 and later; the
  function also pins `SET timezone = 'UTC'`); any other value, an earlier day included, is refused.
  A day the job missed simply has no row; a late or manual run can never store today's state under
  an old date. It is **not** granted to the app role; the daily job calls it. Tests that need
  "yesterday" or "the next day" insert snapshot rows as the owner and call the compute function.
- `public_metrics()` returns the newest snapshot row and nothing else. It never computes. With no
  snapshot yet it returns no row and the route answers `503`.

### 2.2 What is counted (C4 S2)

The population is **exactly ADR-016 §2.2's** (sandbox actions and test-network actions excluded,
ADR-019 §2.9 counts a testnet `x402.payment` like a sandbox action), over **eligible** orgs (§2.4),
by the class of ADR-016 §2.1. Both count windows select `created_at < as_of` and compute the class
with `until = as_of` (ADR-016 §2.1, §2.4), from the states as read when the job runs.

| Field                                | Meaning                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `as_of`                              | the start of the UTC day of the snapshot (§2.3)                           |
| `outcomes_all_time.verified`         | ADR-016 class `verified`                                                  |
| `outcomes_all_time.failed`           | classes `execution_failed` and `verification_failed` (both, said on page) |
| `outcomes_all_time.unknown`          | class `unknown`                                                           |
| `outcomes_all_time.not_checked`      | class `not_checked`                                                       |
| `organizations_with_verified_action` | distinct counted orgs with at least one `verified` action                 |
| `outcomes_30d`                       | the same four counts for actions created in `[as_of - 30 days, as_of)`    |
| `chain_verified_payments`            | `chain_payment` checks that passed on a mainnet (ADR-019), else `null`    |
| `signed_receipts`                    | distinct (action, version) pairs with a stored signature (ADR-018a)       |

- **The four outcomes are published side by side as plain counts.** There is no percentage, no
  rate, no "N%" and no single "verified" figure on its own. The page names each outcome in words
  and gives them equal weight.
- **"Not measured yet" is `null`, never 0** (rule 7 in spirit). A field that cannot be measured is
  `null` as a whole (`outcomes_30d` is `null` as one object, not field by field).
- `chain_verified_payments` and `signed_receipts` are `null` until the migration of ADR-019 or
  ADR-018a exists: the first version of the function checks `to_regclass(...) IS NULL` and returns
  `null`, and the later migration `CREATE OR REPLACE`s it to count. "Mainnet" is the network class
  on the `chain_payment` row, not a deployment flag (a SQL function cannot read environment
  variables, rule 16). `chain_verified_payments` stays `null` until at least **3 distinct counted
  orgs** have a passed mainnet check (C4 n2; for a long time one org would produce every mainnet
  payment, and its daily change would show that org's payments); `signed_receipts` counts
  (action, version) pairs, so a revised version counts again; the page says "signed receipt
  versions".
- Actions that are pending, rejected, denied, lapsed or invalidated are not finished outcomes and
  are not shown.
- **No breakdown** by org, agent, action type, site, connector or day. No list of anything. No
  identifier and no tenant name. Counts are exact: never rounded up, never "trusted by N".
- **Reservations are not public.** A public count of "places reserved" would let anyone submit an
  address and compare the count before and after to learn whether it was already there, and the
  figure is spam-inflatable and unconfirmed. `reservations` is one of the operator-only funnel
  numbers (§3). If the founder wants it public, it needs a threshold of at least 25 and the label
  "unconfirmed e-mail addresses" (§7).

### 2.3 Time and small numbers (C4 S3)

- **Why a snapshot.** ADR-016 §2.4 reads an action's class from its current state: the window
  selects actions, it is not a snapshot in time. A function that classified live "as of 00:00"
  would still move when an old action verifies at 14:00 and would differ between replicas. So the
  numbers are taken once, by the daily job (C1, in the worker; fallback `infra/ops/metrics-snapshot.sh`
  run by hand), at or after 00:05 UTC, and then **do not change for 24 hours**.
- `as_of` is the start of the UTC day of the snapshot; the numbers are the states as read when the
  job ran (§2.2).
  A reader sees a change at most once a day, so polling cannot show when one customer's action
  finished.
- If today's snapshot is not there yet, the route serves the newest older row with its own `as_of`
  (the page shows the date, so it is never an old number labelled as new).
- **Threshold.** Fewer than **10** counted orgs (§2.4): **all five** numbers (`outcomes_all_time`,
  `outcomes_30d`, `organizations_with_verified_action`, `chain_verified_payments`,
  `signed_receipts`) are `null` ("not measured yet"). With one to three customers even a lifetime
  count would show one customer's daily activity as a day-to-day difference. The threshold is a
  constant in the function and is tested for every field.
- `outcomes_30d` counts by creation date but classifies by state on `as_of`; the page says
  "actions started in the last 30 days, in their state on <as_of>".

### 2.4 Which orgs count

An **eligible org** is: not internal, created at least 14 days before `as_of`, and with at least
one action of the population of §2.2 on each of at least 3 distinct UTC days. **Erasure does not
change eligibility**, so an erasure never lowers a lifetime count (that would show on the day one
customer left). A **counted org** is an eligible org that is not erased; counted orgs drive the
threshold (§2.3) and `organizations_with_verified_action`. Sign-up is self-service, so a count of
orgs alone is not a promise that no single customer's numbers can be read; this definition raises
the cost of unlocking the numbers with throw-away accounts, and the page wording (§2.6) states
what remains. The constants live in the function and are tested.

`organizations.internal boolean not null default false` marks Levyrail's own demo account and
staging seeds:

- written only by the table owner through an ops script (`infra/ops`, no runtime login can write
  it). The guard trigger `BEFORE INSERT OR UPDATE OF internal` is SECURITY **INVOKER** (a definer
  guard would see the owner) and, as `guard_users_role` (0109) does, refuses only when (INSERT and
  `NEW.internal`) or (UPDATE and `NEW.internal IS DISTINCT FROM OLD.internal`), unless
  `current_user` is the owner read from `pg_class.relowner` of `TG_RELID`, or a superuser; it is
  `REVOKE ALL … FROM PUBLIC`. "Refuse the app role" would let the worker, which inherits it, and any
  later role through (C4 n1, S1). An insert with the default `false` by any role keeps working, as
  today's tests and sign-up need.
- **Erasure:** an erased org's actions stay in `outcomes_all_time` and `outcomes_30d` as ADR-017a
  and the erasure functions leave them (anonymised, not deleted); the org is **not counted** for the
  threshold and for `organizations_with_verified_action`. A test pins both.

### 2.5 Route behaviour

- Caching follows the row: a row whose `as_of` is **today** is cached until the next UTC midnight
  and sent with `Cache-Control: public, max-age=3600`; an **older** row (the job has not run yet)
  is cached for a few minutes only and sent with a short `max-age` (60 s). Otherwise a read
  between 00:00 and the job would pin yesterday's number for a whole day. A route test pins both
  cases. The in-process cache is keyed by `as_of`, so a flood does not reach the
  database, the per-IP limit class of the public receipt, `405` for any method but GET, no query
  string read.
- Errors are `503 problem+json`. A failed read is never answered with an old number labelled as
  new.
- The response carries no field that is not in §2.2, and a test pins the exact key set.

### 2.6 Wording (rule 10)

The page shows each number with `as_of`, one line of definition, and the sentence "counted from
Levyrail's database; sandbox and test-network actions and accounts Levyrail marked internal are
excluded. The numbers include every other account that meets the minimum in §2.4, including test
accounts of people we know; this is not a count of customers; a small number of accounts can
still make up most of a number." A number is not a guarantee, a certification or a compliance
claim. "Signed" never reads as "verified", and a count of `unknown` or `failed` is never hidden or shown
smaller than `verified`.

### 2.7 Hardening of every new function

`take_public_metrics_snapshot`, `public_metrics`, `reserve_plan` and `funnel_counts`
(`public_metrics_compute` too, as far as it applies):

- `SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp` (as `rate_limit_hit` does),
  schema-qualified names, no dynamic SQL, a fixed column list, owned by a non-superuser.
- `REVOKE ALL … FROM PUBLIC`, then `GRANT EXECUTE`: `public_metrics` and `reserve_plan` to the app
  role; `take_public_metrics_snapshot` to the worker role **and not to the app role** (this changes
  ADR-015 §2.5, header); `public_metrics_compute` to nobody. The worker
  inherits the app role's grants (ADR-015 §2.2, `INHERIT TRUE`), so it holds `public_metrics` and
  `reserve_plan` as well, which is harmless; the API's login (`levyrail_runtime`) cannot reach
  `take_public_metrics_snapshot`. `funnel_counts` goes to one NOLOGIN group that holds exactly
  this function (the pattern of migration 0046, `levyrail_ops` / `ops_snapshot()`), a new group
  because the funnel includes reservation counts; the operator logs in as a member of it, not as
  the table owner. C2 creates that login in the migrate job (its password is a new secret
  `LEVYRAIL_…_PASSWORD` set in Render, never in the repo) and teaches the migrate role checks
  (`groupProblems`) about the new group, in PR 2d. The auth role (ADR-005a) gets none.
- `public_metrics_snapshots` and `plan_reservations`: RLS on, **no policy and no table grant** to
  any runtime role. They are global tables, a deliberate exception to rule 2's tenant-scope form;
  §5 items 5 and 8 take the place of a two-tenant test, and the two-org fixtures of §5 items 1–4
  prove the aggregates never list a tenant.
- `reserve_plan` validates inside the function: the plan list, `clients` 1–1000, `consent` true, the
  e-mail with the `people_email_format` expression, the `consent_text_version` format. Adding a plan
  needs a migration.

### 2.8 ADR-016 §2.6

ADR-016 §2.6 says a verified rate appears on nothing public. This ADR amends it: public **plain
counts** are allowed. A reader can divide them; we accept that. The page computes no ratio, shows
the four with equal weight and never shows `verified` alone.

## 3. Decision: the funnel (operator only)

One function `funnel_counts(p_since timestamptz, p_until timestamptz)` returns four numbers for the
half-open period `[p_since, p_until)`; `infra/ops/funnel.sh` loops over weeks and over the whole
period. Non-internal orgs only; erased people and orgs are not counted.

- **sign-ups**: people whose `created_at` is in the period and who are not erased;
- **first non-sandbox action**: orgs whose _first ever_ such action is in the period;
- **first receipt in a terminal state**: orgs whose first ever receipt in VERIFIED, FAILED or
  UNKNOWN is in the period (UNKNOWN counts as an outcome, not as a win);
- **reservations**: distinct addresses (lower-cased, so `a+b@…` and dots stay separate), unconfirmed,
  whose `created_at` is in the period.

Rules:

- **EXECUTE for the ops group of §2.7 only**, no per-person or per-org output. It is separate from `public_metrics()`:
  a different audience and a different EXECUTE (C4 agreed).
- Read by `infra/ops/funnel.sh` (C2): it prints to the operator's terminal, plus the count of
  `plan_reservations` rows older than 12 months so an overdue purge is visible (§4). Nothing is
  stored, sent or shown to anyone else.
- **No web analytics, no cookies and no third-party script** on the public page in v1. Page views
  are not measured; the funnel starts at sign-up. Visit analytics would be a separate privacy
  decision for the founder.

## 4. Decision: "reserve a place" for a paid plan

Not a payment. Nothing is charged and nothing is promised.

- `POST /public/plan-reservations`, `application/json` only, a small body limit, body
  `{ email, plan, clients, consent, consent_text_version, human_check }`. `plan` is a closed list
  (the names come from the coordinator; placeholders `plan_1..plan_3` until then). `clients` is an
  integer from 1 to 1000. **No free-text field.** `consent` must be `true`. The route accepts the
  web origin only (no wildcard CORS).
- **Human check:** the existing Turnstile check (`LEVYRAIL_HUMAN_CHECK`). The route is `503` if the
  check is unconfigured; `fake` is development and staging only, as `config.ts` already enforces.
  The Turnstile call sends the visitor's IP to Cloudflare; the privacy text says so.
- **Limits** (numbers are the v1 values, a constant each): per IP 5 per hour; per e-mail 3 per day;
  and a global ceiling of 500 **attempts** (calls that pass the human check) per UTC day, counted
  before `reserve_plan` runs, then `503`, so a distributed bot cannot fill the table. The ceiling
  does not depend on the address and counts repeats too, so it answers the same for a new and a
  known one (counting only new rows would let an attacker fill the day to the edge and learn from
  the next answer whether a target address was already there). Every attempt counts, not only
  new rows, so no limit answers differently for a new and a known address (the per-address `429`
  shows only that the day's three attempts are used, whether or not a row exists). The ceiling is
  counted before the per-address limit, so repeats of one known address reach it too. Bucket keys
  are `plan_ip:<hmac>`, `plan_email:<hmac>` and `plan_global:<hmac>` (the class names keep these
  counters apart from the `/v1` and sign-in ones), the keyed hash of `LEVYRAIL_IP_HASH_KEY`,
  never the raw address; a bucket expires
  with its window (at most one day) and `erase-reservation.sh` need not touch it. Anyone can use
  up a victim's 3 attempts per day; that is accepted.
- **Table `plan_reservations`** (global, not tenant data; §2.7): `id`, `email` (lower-cased only, the
  `people_email_format` check, plus `CHECK (email = lower(email))` and `unique (email, plan)` on the
  table as well as in the function), `plan`, `clients`, `consent_text_version`, `consented_at`
  (set by `reserve_plan` from `now()`, never from the body), `created_at` (C4 S4). **Not stored: IP address, user agent, any other header.** Written only by
  `reserve_plan(...)`: `INSERT … ON CONFLICT (email, plan) DO UPDATE` with no column changed (PR 2b:
  with `DO NOTHING` a known address commits read-only, without a WAL flush, so its timing would
  tell it from a new one). The first row's `clients`, version and `consented_at` stay; the function
  returns nothing and the route never branches on whether a row was inserted. The address arrives
  as the contract's `normalizeEmail` gives it (trimmed, NFC, lower case); the function and a
  table check refuse any other form, so one address has one spelling.
- **Consent is recorded, not proven.** The row records which wording the submitter was shown
  (`consent_text_version`), not that the owner of the address agreed: anyone can type someone
  else's address. No mail goes out until a confirmed double opt-in (a separate ADR). The lawful
  basis is consent. `consent_text_version` is one id from a closed list in the repo, covering the
  consent sentence **and** the privacy text shown beside it (including the 12 months); the API
  refuses an unknown id (`400`) and the function checks the format. The wording is a placeholder
  until C6 and the founder approve it (§7): "Levyrail stores my e-mail and chosen plan for up to 12
  months so it can e-mail me to confirm the address and then tell me once about this plan. Nothing
  is charged." (It covers the confirmation mail of the later double opt-in, so old rows can be
  mailed then.) That placeholder is id `plan-reservation-v0`. The approved wording (maintainer
  decision of 17/12, §7) is id `plan-reservation-v1`: the consent sentence "Levyrail may keep my
  email address, the plan I chose and my number of clients for up to 12 months, to ask me to
  confirm the address and then to write to me once about this plan. Nothing is charged and nothing
  is promised." and the section "Reserving a place on a paid plan" of the landing's privacy page
  (`infra/landing/privacy.html`, C6). `v0` stays in the list only until the form sends `v1`. The privacy text makes no compliance claim, for example not "GDPR compliant".
- **Response:** `202` with an empty object, the same for a new and for a repeated address (no way to
  learn who reserved).
- **No e-mail is sent in v1.** Sending to an address nobody has confirmed would turn the form into
  a mail relay.
- **Retention and erasure:** rows are kept 12 months from `created_at`.
  `infra/ops/erase-reservation.sh` (C2; dry run by default, prints counts only, same style as
  `erase-account.sh`) has two modes that exclude each other: `<email>` deletes that address;
  `--older-than-months 12` deletes expired rows. The runbook sets a monthly operator step for the
  second; `funnel.sh` shows the overdue count. Database backups keep a deleted row until their own
  expiry; the privacy text says so. `erase_account` of a person does **not** touch this table (a
  separate table, a separate script), but an erasure request about a person covers every copy of
  their address: the runbook runs `erase-account.sh` **and** `erase-reservation.sh <email>`, and the
  privacy text says the same. The reservation route (3b) does not go live before the erase script
  and its runbook step (3c) are merged, so no row is stored without a way to erase it (C4 S2 on
  #1447).

## 5. Acceptance tests (two orgs, two sites, PostgreSQL)

1. The snapshot counts only the population of §2.2 and only eligible orgs; a second org's actions
   are added, never listed; no org or action identifier appears in the row. A testnet action is in
   no outcome count.
2. An org marked internal is left out; the app role's and the worker role's UPDATE of
   `organizations.internal` are refused; an insert with the default `false` still works; sign-up
   and erasure (owner-run definer paths) still work; an erased org's actions stay in
   `outcomes_all_time`, and it is not counted for the threshold and for
   `organizations_with_verified_action` (needs 2c).
3. The four outcome counts equal the ADR-016 classes `verified`, `execution_failed` +
   `verification_failed`, `unknown`, `not_checked` for a fixture with one action of each class;
   pending, rejected, denied, lapsed and invalidated actions are in none of them; a
   pending/not_checked pair around the 24 h edge of ADR-016 §2.1 is classed with `until = as_of`.
4. With 9 counted orgs all five numbers are `null`; with 10 the three outcome and org fields are
   numbers and the other two are as item 6. An org with no action, an org younger than 14 days and
   an org with actions on fewer than 3 distinct days is not eligible.
5. A day has one snapshot: a second `take_public_metrics_snapshot` for the same `as_of` changes
   nothing; an action verified after the snapshot is not in `public_metrics()` until the next
   day's snapshot (tested with owner-inserted rows and `public_metrics_compute`); any `p_as_of`
   other than the start of the current UTC day (a future, an earlier or a non-midnight one) is
   refused, also with a session `TimeZone` other than UTC; `public_metrics()` never computes (an
   empty table gives no row).
6. `chain_verified_payments` and `signed_receipts` (fixture with at least 10 counted orgs): in a
   scratch schema without the tables, `null`; `signed_receipts` with the table and no row is `0`;
   `chain_verified_payments` is `null` until 3 distinct counted orgs have a passed mainnet check,
   then the count; a testnet row is never counted.
7. Split by PR: 7a `reserve_plan` (PR 2b), 7b snapshot, compute and `public_metrics` (PR 2c, with
   the ADR-015 list and test edit of the header), 7c `funnel_counts` and the ops group (PR 2d).
   Privileges (`has_function_privilege`): false for PUBLIC and the auth role on all four functions;
   the app role has `public_metrics` and `reserve_plan` and not `take_public_metrics_snapshot`; the
   worker role has `take_public_metrics_snapshot` (and the other two by inheritance); the API's
   login cannot reach `take_public_metrics_snapshot`; `funnel_counts` is executable by the
   NOLOGIN ops group and by nobody else but the owner; `public_metrics_compute` by nobody. A
   shadowing table in `pg_temp` changes no result.
8. `reserve_plan` is the only writer: the app role's INSERT, UPDATE and SELECT on
   `plan_reservations` and `public_metrics_snapshots` are refused; a repeat of (`email`, `plan`)
   leaves the first row byte-identical; a plan outside the list, `clients` outside 1–1000,
   `consent = false` and an unknown or malformed `consent_text_version` are refused; no IP or header
   column exists.
9. `funnel_counts` returns the four numbers of §3 for a half-open period, only for non-internal
   orgs, and nothing per person or org.
10. Route tests (C2): the exact key set of the metrics body (a new key fails the test); `null`
    fields; `405` on POST; `503` on a database error and with no snapshot, never a stale number
    labelled as new; the reservation route answers the same `202` for a new and a repeated
    address; a missing human check, a bad plan and a missing consent are `400` problems with
    no stack and no echo of the address; the three limits fire (the global ceiling can be reached by
    repeats of one known address), and no bucket key holds an `@`.
11. Scripts (CI Postgres job): `erase-reservation.sh` is a dry run by default, `--execute` deletes
    exactly the rows of that address and leaves a second address untouched, the older-than mode
    deletes only expired rows, and the two modes together are refused; the runbook says an erasure
    request runs both `erase-account.sh` and `erase-reservation.sh`; `funnel.sh` prints the
    overdue count; `metrics-snapshot.sh` is idempotent for one day.
12. The daily snapshot job (C1) runs once a day and a failed run is visible in the worker log and
    the heartbeat; a missed day leaves the older row served with its own `as_of`.

## 6. Expected PRs (rule 11)

At most two PRs of one author are open at a time (rule 11); dependencies are named and a PR that
needs another opens after that one has merged.

1. C3: contract and spec (`PublicMetricsResponse`, `PlanReservationRequest`, §6.6c), docs.
2. C1, migrations and functions, one concern each:
   - 2a: `organizations.internal` and its guard (§5 item 2, without its erased-org half);
   - 2b: `plan_reservations` and `reserve_plan` (§5 items 7a, 8);
   - 2c: `public_metrics_snapshots`, `public_metrics_compute`, `take_public_metrics_snapshot`,
     `public_metrics`, the daily job, and the ADR-015 reviewed-list and merged-test edit of the
     header (§5 items 1, 2 erased-org half, 3–6, 7b, 12; needs 2a);
   - 2d: `funnel_counts` and the ops group (§5 items 7c, 9; needs 2a and 2b).
3. C2: before 3a, the `rls-smoke` list (header); 3a the metrics route (needs 2c); 3b the
   reservation route (needs 2b; it may merge first, but it does not go live before 3c is merged,
   §4); 3c the scripts and the runbook (needs 2b, 2c and 2d; §5 items 10–11).
4. C8: the page and the form.
5. C6 with the founder: the privacy text and the consent wording ids, before 3b is deployed.

## 7. Open for the coordinator and the founder

- The plan names and tiers for the form.
- Visit analytics: the v1 answer is none (§3); the founder may overrule it.
- ~~The wording of the consent sentence and the privacy text~~: approved 17/12 as
  `plan-reservation-v1` (§4). The backup expiry in days in the privacy text is still open.
- Whether `reservations` may ever be public (§2.2): only with the threshold and label named there.
- The snapshot job's home: the worker (C1 agrees: single flight like the sign-in sweep in
  `apps/worker/src/loop.ts`, result logged with the heartbeat; a second run is harmless because of
  `ON CONFLICT DO NOTHING`); `infra/ops/metrics-snapshot.sh` stays the fallback and runs as the worker login.
- Who runs the monthly retention step (§4) if the founder is the only operator.
