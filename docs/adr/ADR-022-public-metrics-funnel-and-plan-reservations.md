# ADR-022 — Public numbers, the sign-up funnel and "reserve a place"

- Status: **Proposed** (wave 2, grant and first-customer work)
- Date: 2026-12-14
- Ticket: wave 2 · hard rules 2, 6, 7, 8, 10 and 16
- Agreed so far, on issue #278:
  - the work and its owners, coordinator 7671336304 (item 3) and 7676453405;
  - the interface, C2 7679024975, and its review by C4 (7679385321): S1–S4 and two nits, all
    accepted and written below.
- Amends: ADR-016 §2.6 by reference only (it keeps the verified rate private; this ADR publishes
  plain counts and no rate, §2.2). It adds an unauthenticated write route, a table of personal data
  and a flag on `organizations`, which is why it is an ADR (rule 8).
- Owners of the code that follows:
  - C1: the migration, the functions and their tests (§5 items 1–10).
  - C3: the contract and the spec (`PublicMetricsResponse`, `PlanReservationRequest`, spec §6.6b).
  - C2: the two public routes, the two operator scripts and their runbook.
  - C8: the page and the form (`apps/web`).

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

### 2.1 The route

`GET /public/metrics`: no credential, like `GET /public/receipts/{public_id}`. It returns one JSON
object computed by **one database function**, `public_metrics()` (SECURITY DEFINER, no argument,
returns one row, EXECUTE for the app role). The route only serialises the row. A number never comes
from a file, from the web build or from a hand-edited constant.

### 2.2 What is counted (C4 S2)

All counts are over actions with `sandbox = false` whose org is counted (§2.4), by the class of
ADR-016 §2.1, as of the time in §2.3.

| Field                                | Meaning                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `as_of`                              | the start of the UTC day of the read (§2.3)                                |
| `outcomes.verified`                  | ADR-016 class `verified`                                                   |
| `outcomes.failed`                    | classes `execution_failed` and `verification_failed`                       |
| `outcomes.unknown`                   | class `unknown`                                                            |
| `outcomes.not_checked`               | class `not_checked`                                                        |
| `organizations_with_verified_action` | distinct counted orgs with at least one `verified` action                  |
| `outcomes_30d`                       | the four outcome counts for actions closed in the last 30 days (§2.3)      |
| `chain_verified_payments`            | `chain_payment` checks that passed on a mainnet (ADR-019), else `null`     |
| `signed_receipts`                    | distinct (action, version) with a stored signature (ADR-018a), else `null` |
| `plan_reservations`                  | distinct people who reserved a place (§4)                                  |

- **The four outcomes are published side by side as plain counts.** There is no percentage, no
  rate, no "N%" and no single "verified" figure on its own. ADR-016 §2.6 keeps a verified rate
  private and never shows a bare figure without its denominator; a public numerator alone is the
  weaker form of the same problem. The page names each outcome in words.
- **A pending number is `null`, never 0** (rule 7 in spirit). `chain_verified_payments` stays
  `null` until ADR-019's code is merged and mainnet is on; a test network counts like a sandbox
  action and is never added (ADR-019). `signed_receipts` stays `null` until ADR-018a's table
  exists. The page says "not measured yet" for `null`.
- Actions that are still pending, rejected, denied, lapsed or invalidated are not finished
  outcomes and are not shown.
- **No breakdown** by org, agent, action type, site, connector or day. No list of anything. No
  identifier and no tenant name. Counts are exact: never rounded up, never "trusted by N".

### 2.3 Time and small numbers (C4 S3)

- The numbers are computed **as of the start of the UTC day** and cached for that day. `as_of` is
  that instant. They do not move every few minutes, so a reader cannot see when a given customer's
  action finished by polling.
- `outcomes_30d` is `null` until at least **10 counted orgs** exist (the threshold is a constant in
  the function, tested). Before that the page shows "not measured yet".
- `organizations_with_verified_action` is a plain number; with one or two orgs it is still a
  number, not an identifier.

### 2.4 Which orgs count

Every org except those an operator marked internal (Levyrail's own demo account, staging seeds).
`organizations.internal boolean not null default false`:

- set only by the table owner through an ops script (`infra/ops`, no runtime login can write it): a
  guard trigger, like `users_role_guard` (0109), refuses the app role's UPDATE (C4 n1). Test: the
  app role's `UPDATE organizations SET internal = ...` is refused.
- Without it our own demo account would inflate the numbers, and Levyrail does not publish a number
  that includes its own demo.
- **Erasure:** an erased account's actions stay in the aggregate only as ADR-017a and the erasure
  functions leave them (the data is anonymised, not deleted); C1 states in the migration which way
  each count moves and a test pins it.

### 2.5 Route behaviour

- `Cache-Control: public, max-age=3600` (the data is daily), an in-process cache so a flood does
  not reach the database, the per-IP limit class of the public receipt, `405` for any method but
  GET, no query string read.
- Errors are `503 problem+json`. A failed read is never answered with an old number labelled as
  new.
- The response carries no field that is not in §2.2, and a test pins the exact key set.

### 2.6 Wording (rule 10)

The page shows each number with `as_of`, one line of definition, and the sentence "counted from
Levyrail's database; sandbox actions and Levyrail's own demo accounts are excluded". A number is
not a guarantee, a certification or a compliance claim. "Signed" never reads as "verified", and a
count of `unknown` or `failed` is never hidden or shown smaller than `verified`.

## 3. Decision: the funnel (operator only)

Three counts, per week and since the start: **sign-ups** (people created and not deleted),
**orgs with a first non-sandbox action**, **orgs with a first receipt in a terminal state** (a
terminal state is VERIFIED, FAILED or UNKNOWN; UNKNOWN counts as an outcome, not as a win).

- One function `funnel_counts(p_since timestamptz)`, **owner-only EXECUTE**, no per-person or
  per-org output. It is separate from `public_metrics()`: a different audience and a different
  EXECUTE (C4 agreed).
- Read by `infra/ops/funnel.sh` (C2): it prints to the operator's terminal. Nothing is stored,
  sent or shown to anyone else.
- **No web analytics, no cookies and no third-party script** on the public page in v1. Page views
  are not measured; the funnel starts at sign-up. Visit analytics would be a separate privacy
  decision for the founder.

## 4. Decision: "reserve a place" for a paid plan

Not a payment. Nothing is charged and nothing is promised.

- `POST /public/plan-reservations`, body `{ email, plan, clients, consent, consent_text_version,
human_check }`. `plan` is a closed list (the names come from the coordinator; placeholders
  `plan_1..plan_3` until then). `clients` is an integer from 1 to 1000. **No free-text field.**
  `consent` must be `true`.
- **Human check:** the existing Turnstile check (`LEVYRAIL_HUMAN_CHECK`), a per-IP and a per-e-mail
  limit (the existing `rate_limit_hit`).
- **Table `plan_reservations`** (global, not tenant data; RLS on, no runtime grant): `id`, `email`
  (lower-cased, the `people.email` check), `plan`, `clients`, `consent_text_version`,
  `consented_at`, `created_at` (C4 S4). **Not stored: IP address, user agent, any other header.**
  Written only by a SECURITY DEFINER `reserve_plan(...)`. Unique on (`email`, `plan`): a repeat is a
  replay, not a second row.
- **Consent is provable:** `consent_text_version` is a fixed id of the exact wording the page showed
  (the wording lives in the repo under that id, so a later change gets a new id). The wording is:
  "Levyrail may e-mail me once about this plan. Nothing is charged."
- **Response:** `202` with an empty object, the same for a new and for a repeated address (no way to
  learn who reserved).
- **No e-mail is sent in v1.** Sending to an address nobody has confirmed would turn the form into
  a mail relay, and there is no opt-in yet. The consent only records that a single message may be
  sent later; any mail waits for a confirmed double opt-in, which is a separate ADR.
- **Retention and erasure:** rows are kept 12 months. `infra/ops/erase-reservation.sh <email>`
  (C2; dry run by default, prints counts only, same style as `erase-account.sh`) deletes by address
  and, with `--older-than-months 12`, the expired rows; the operator runs it by hand in v1 (no
  scheduler). The page's privacy text gives the same number and says how to ask for removal.
- Counted on the metrics page as `plan_reservations` (distinct addresses). Waitlist sign-ups join the
  funnel (§3) as one more source and are not in the public numbers.

## 5. Acceptance tests (two orgs, two sites, PostgreSQL)

1. `public_metrics()` counts only `sandbox = false`, only counted orgs; a second org's actions are
   added, never listed; no org or action identifier appears in the row.
2. An org marked internal is left out; the app role's UPDATE of `organizations.internal` is refused.
3. The four outcome counts equal the ADR-016 classes `verified`, `execution_failed` +
   `verification_failed`, `unknown`, `not_checked` for a fixture with one action of each class;
   pending, rejected, denied and lapsed actions are in none of them.
4. `outcomes_30d` is `null` with 9 counted orgs and a number with 10.
5. A number computed twice in one UTC day is the same; one moves at the day boundary (a clock
   argument, not `now()`).
6. `chain_verified_payments` and `signed_receipts` are `null` while their tables or mainnet are
   absent; a testnet `chain_payment` is never counted.
7. `reserve_plan` is the only writer: the app role's INSERT, UPDATE and SELECT on
   `plan_reservations` are refused; a repeat of (`email`, `plan`) is one row; a plan outside the
   list and `clients` outside 1–1000 are refused; `consent = false` is refused; no IP or header
   column exists.
8. `funnel_counts` is refused to the app role; it returns three numbers and nothing per person or
   org.
9. Route tests (C2): the exact key set of the metrics body (a new key fails the test); `null` fields;
   `405` on POST; `503` on a database error and never a stale number; the reservation route answers
   the same `202` for a new and a repeated address; a missing human check, a bad plan and a missing
   consent are `400`/`403` problems with no stack and no echo of the address; the limits fire.
10. Erasure: `erase-reservation.sh` is a dry run by default, `--execute` deletes exactly the rows of
    that address and leaves a second address untouched; the older-than mode deletes only expired
    rows.

## 6. Expected PRs (rule 11)

1. C3: contract and spec (`PublicMetricsResponse`, `PlanReservationRequest`, §6.6b), docs.
2. C1: migration (`organizations.internal` and its guard, `plan_reservations`, `reserve_plan`,
   `public_metrics`, `funnel_counts`) and its tests (§5 items 1–8).
3. C2: the two routes and tests (§5 item 9); then the two scripts, their tests and the runbook
   (§5 item 10).
4. C8: the page and the form.

## 7. Open for the coordinator and the founder

- The plan names and tiers for the form.
- Visit analytics: the v1 answer is none (§3); the founder may overrule it.
- The wording of the consent sentence, which the privacy text must repeat.
