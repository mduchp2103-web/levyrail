# ADR-009 — The `x402.payment` action type and wallet limits

- Status: **Proposed** (C1, 6/12/2026; for C4 to review; founder decisions D1–D4 of 5/12 are in
  the spec §8)
- Date: 2026-12-06
- Ticket: LEV-020 (debut feature 6)
- Spec: `docs/debut/f6-x402-wallet-limit-spec.md` (what the feature does and its tests). This ADR
  fixes the names, the tables, the value type and the changes to public shapes, so that code can
  start (hard rule 8). Where the two differ, the spec says what, this ADR says how.
- Amends: ADR-006 (one more registered type), ADR-007 §2.3 (a typed block on the result report),
  ADR-007 §2.5 (for `x402.payment` only, a live `failed` report that names a transaction goes
  `DISPATCHING → UNKNOWN`, §2.5 below; amendment of 8/12/2026, #845 item 2),
  the receipt (one additive block), `docs/api-spec-v1.md` (new routes and three Problem codes;
  public shapes belong to C3)
- Also amends: `docs/debut/f4-anomaly-kill-switch-spec.md` (one more alert rule,
  `x402_report_mismatch`: alert only, it never turns a switch on by itself) and the spec of this
  feature §4 and §7 (the re-check of §2.4a and its tests)
- Read with: ADR-004a (the cost budget, which this does **not** use), ADR-008 (kill switch)

## 1. Context

An agent with an x402 wallet can pay any amount to anyone. The founder decided (spec §8, D1) that
the agent asks Levyrail before it signs and Levyrail answers by policy and by a limit a person set
for that wallet. Levyrail holds no key and no funds and sends nothing (hard rule 10).

Three things are new and cannot be changed cheaply later: a value type that is not money in the
sense of hard rule 1, a second ledger next to the cost budget, and new fields on the report and
the receipt.

## 2. Decision

### 2.1 A pure package, and what stays in the database

Founder, #278 7446024805 (a)(1): the logic that needs no database is a pure package with tests.

- **`packages/x402-payment`** (new, C1; no database, no I/O): the adapter of the type
  `x402.payment`, the value type of §2.2, the closed list of networks and assets, and the function
  that renders an atomic amount in the asset's decimals as an exact string.
- **`packages/db`**: one migration (three tables and their functions) and the calls from the
  existing propose, decision, report, expiry and resolution paths.
- The comparison against the limit exists **once, in SQL**, under the lock of §2.4. The package has
  no second copy of it.

### 2.2 The value type `AtomicAmount`

An amount of a token in its smallest unit. It is **not** the cost micro-unit of hard rule 1: it
never passes through `packages/money`, is never added to a cost, and is never converted to a
currency.

| Where      | Form                                                                                   |
| ---------- | -------------------------------------------------------------------------------------- |
| JSON       | a decimal string matching `^(0\|[1-9][0-9]{0,77})$` (fits an unsigned 256-bit integer) |
| TypeScript | `bigint`, made only by the package's parser; never `number`                            |
| PostgreSQL | `numeric(78,0)` with a `CHECK (value >= 0)`                                            |

A payment's amount is greater than zero. A limit may be zero (the wallet may pay nothing). The
display form (`"1.25"` for 1 250 000 units of an asset with 6 decimals) is an exact string made on
the server from the closed asset list; nothing is rounded.

### 2.3 The type `x402.payment`

Payload schema `levyrail.x402_payment.v1`, exactly the fields of the spec §2, validated strictly
(an unknown field is refused). The adapter:

- lower-cases `wallet`, `asset` and `pay_to` (EVM addresses, `0x` and 40 hex digits) and refuses any
  other form; refuses a `network` or `asset` outside the closed list (version 1:
  `eip155:8453` with USDC, and `eip155:84532` with its test USDC);
- canonicalises `resource` with the rules of `http.request` (https only) and sets the snapshot's
  `target` to it, so `action_type` and `target.hosts` policy conditions work unchanged (the query
  string: §2.3a);
- declares `execution_mode: delegated` only (a managed proposal of this type is refused), no
  `planned_checks` in version 1, and evidence level `self_reported`.

The type is registered in the API registry like the connector types. It is available only in
`delegated` mode, so the worker never dispatches it.

### 2.3a The resource's query string (founder, 7/12/2026, issue #278)

Many paid resources carry their parameters in the query (`/v1/report?month=2026-11`), and a query
is also where API keys and signed tokens travel (issue #298). The founder decided: the resource is
stored and matched by **origin and path**; a query is kept **only as a hash**, never as text.

- The agent sends the URL it will pay for, with or without a query. Userinfo, a fragment, a bare
  `?` and anything `http.request` would refuse in the part before the `?` stay `invalid_resource`.
  The query is at most what fits the 2 048 characters of the whole URL and holds no character the
  URL parser would repair (space, control, backslash, `#`).
- The stored payload's `resource`, and the snapshot's `target.url`, are the canonical origin and
  path **without** the query. When the URL had a query, the payload also has
  `resource_query_sha256`: the SHA-256, in lower-case hex, of the query's characters exactly as
  sent (the text after the first `?`, UTF-8). Without a query the key is absent, not `null`.
- Both are in the snapshot hash, so hard rule 4 holds for the whole URL: an approval of
  `…/report?month=2026-11` is not an approval of `…/report?month=2026-12`. Policy conditions and
  the wallet's recipient list read origin and path only.
- The query text is not stored anywhere by this path: not in the snapshot, an event, the
  idempotency record (a hash of the prepared payload) or a log line. An approver sees origin and
  path and, when there was a query, that there was one ("with parameters"), not its content.
- The receipt's `x402.resource` is origin and path. An additive `resource_query_sha256`
  (`string | null`) on that block is C3's contract to add; until then the receipt omits it.
- An agent that wants to check what was approved hashes its own query and compares.

### 2.4 Tables (one migration, C1)

All three have row-level security by org, no direct write by a runtime role, and a two-tenant
test. The wallet key everywhere is (`org_id`, `network`, `asset`, `wallet`).

1. **`wallet_limits`**: one row per wallet key. `max_per_payment`, `max_per_day`,
   `max_per_month` (`AtomicAmount`, each nullable = no limit of that kind),
   `allowed_recipients` (`text[]`, null = any; at most 100 addresses), `updated_at`,
   `updated_by_user_id`. Writer: `set_wallet_limit(...)`, as **a user of exactly the session's
   org**; an agent key has no user and is refused. It lower-cases the wallet and every recipient
   as the adapter does, and refuses a duplicate recipient and anything that is not `0x` and 40 hex
   digits. A row is never deleted: a wallet is closed by setting every limit to zero (§2.4a makes
   that stop proposals already held).
2. **`wallet_limit_events`**: append-only, one row per call of `set_wallet_limit` with the old
   and new values, in the same transaction.
3. **`wallet_spend`**: append-only, one row per `x402.payment` action that passed the check:
   `action_id` (unique), the wallet key, `pay_to`, `amount` (approved), `counted_day` (the UTC
   date of the hold on the database clock; the month is derived from it), and the limits and
   totals as they were at the hold (`limit_snapshot`, for the receipt). Its state is in
   **`wallet_spend_events`**, append-only: `HELD` (with the row), then at most one of `SPENT` or
   `RELEASED`; a `SPENT` event carries `counted_amount` (§2.6). A second terminal event for the
   same row is refused by the database.

**The check**, `wallet_hold(action)`, a `SECURITY DEFINER` function called inside the propose
transaction after the policy answered `ALLOW` or `REQUIRE_APPROVAL` and after the kill-switch and
cost-budget steps:

1. `SELECT … FOR UPDATE` on the wallet's limit row. No row → `wallet_not_registered`.
2. `allowed_recipients` set and `pay_to` not in it → `wallet_recipient_not_allowed`.
3. `amount > max_per_payment` → `wallet_limit_exceeded` (`per_payment`).
4. Sum of the counted amounts of this wallet's rows that are not `RELEASED`, for `counted_day` =
   today and for the same month, plus `amount`, against `max_per_day` and `max_per_month` →
   `wallet_limit_exceeded` (`per_day` or `per_month`).
5. Otherwise insert the row and its `HELD` event.

A refusal raises, so the whole propose transaction rolls back: no action, no event, no hold (as
`budget_exceeded` today). The row lock makes two proposals that fit only once take turns; the test
also runs under `REPEATABLE READ`. A policy `DENY` never reaches this function.

### 2.4a The limit is checked again at approval and at the token

The check at propose alone would let a proposal held earlier be approved and paid after a person
lowered the limit, removed its recipient or closed the wallet. So `wallet_recheck(action)` runs
inside the transaction of **the approval decision** and of **the token issue**, under the same
`FOR UPDATE` lock on the limit row, against the **current** row:

- `pay_to` is no longer allowed, or `amount > max_per_payment`, or **any** limit of the row is zero
  (a zero limit of any kind means the wallet may pay nothing; amended 7/12 from "every limit")
  → the action becomes `INVALIDATED` with the closed reason `wallet_limit_changed`, and both holds
  are released, in that transaction. An approval is still recorded as given and the action is
  invalidated right after it; a token request is refused (`409 action_not_executable`, detail
  `wallet_limit_changed`) and the invalidation is committed.
- A trigger on `execution_tokens` is the last net: no token row is written for an `x402.payment`
  whose re-check does not pass, or that has no live hold (`wallet_hold_missing`).
- The day and month totals are not compared again: this amount is already counted in them.
- Lock order on every path: the budget of the hold, then the limit row (ADR-004a §2), so payments of
  one wallet at the same time take turns and never end each other as a deadlock.

Stated limit: once a token is issued the agent may pay; a limit lowered after that moment cannot
recall it. The kill switch does not either, for the same reason. Token lifetimes are short
(ADR-007).

### 2.5 When a hold ends

One function, `wallet_settle()`, a trigger on the action's events: it runs in the transaction of
each step that changes the action's state and reads the outcome from that state, so no path can
leave a hold behind and no caller can end one early (amended 7/12 with the migration: it was
`wallet_settle(action_id, outcome)` called by each path). It does nothing for an action without a
`wallet_spend` row.

| The action…                                                   | Event                |
| ------------------------------------------------------------- | -------------------- |
| is rejected, cancelled, invalidated or expires before a token | `RELEASED`           |
| reports `failed` with no `transaction`                        | `RELEASED`           |
| reports `failed` with a `transaction`                         | none: stays `HELD`   |
| reports `succeeded`                                           | `SPENT`              |
| reports `unknown`, or its token expires with no report        | none: stays `HELD`   |
| is resolved by a person as succeeded / as failed              | `SPENT` / `RELEASED` |

Unknown is never assumed unpaid (hard rule 5). A held amount keeps counting in its `counted_day`
only.

**A `failed` report that names a transaction is not a release** (amendment of 8/12/2026, issue #845
item 2; for `x402.payment` only, every other type keeps ADR-007 §2.5). "Names a transaction" means
the stored report has a non-null `external_action_id`: the block's `transaction` is required and is
always copied to it (§2.6), and a report without the block may still carry one. A transaction says
something was sent on-chain, so the money may have left whatever the agent calls the outcome. Such a
report is stored as reported, and the execution goes `DISPATCHING → UNKNOWN` (source `report`,
reason `failed_with_transaction`, a closed code) instead of `FAILED`; the answer to the report shows
`execution_status: "UNKNOWN"`. The hold stays `HELD` and a person resolves it by the path of
`unknown` (`POST /v1/actions/{id}/resolution`, api-spec §4.7): `confirmed_not_written` → `RELEASED`;
`confirmed_executed` → `SPENT`, counting by the rules of §2.6 when the report carried the block
(`max` within one network, asset and payer, else the approved amount), and the approved amount when
it did not. Nothing is retried and nothing is released automatically (hard rule 5). The cost hold
follows api-spec §4.7 for `UNKNOWN`. The receipt shows `report.outcome: "failed"`,
`report.external_action_id`, `x402.reported` when the block was sent, and `x402.state: "held"` until
the resolution. A `failed` report with no transaction releases as before.

Follow-ups of this amendment: api-spec §4.3 and §4.14 (C3) and
`docs/debut/f6-x402-wallet-limit-spec.md` §4 and test 5 say the same in their PRs; the database
change is C1's.

### 2.6 The report

`POST …/result` accepts, for this type only, an optional typed block `x402`:
`{ network, asset, payer, pay_to, amount, transaction }`, validated for form only (an address, a
CAIP-2 id, an `AtomicAmount`): a report may name an asset or network outside the closed list, and
it is stored as reported. `transaction` is also the `external_action_id`.

- Fields that differ from the approved snapshot are listed on the receipt (`mismatch`).
- **Atomic amounts are comparable only within one asset.** When the reported `network`, `asset`
  and `payer` equal the approved network, asset and wallet, `counted_amount` of the `SPENT` event
  is `max(approved amount, reported amount)`: never lower than what was approved. A higher
  reported amount may put the day over its limit: that is recorded, not refused (the payment
  already happened), and the next proposal is refused.
- When any of the three differs, the amounts are in different units or of different wallets:
  `counted_amount` is the **approved amount**, never a `max` across them.
- A report whose `pay_to`, `network`, `asset` or `payer` differs from the approved snapshot also
  records an anomaly alert through the path of feature 4 (rule code `x402_report_mismatch`), in
  the same transaction: money that went elsewhere is not only a list entry on a receipt.
- **A `succeeded` report always carries the block** (amendment of 7/12/2026, issue #845 item 1,
  from C4's review of #840). Without it the count would be the approved amount on the agent's
  word alone: an agent that paid more and left the block out would be under-counted. The database
  refuses such a report (`report_invalid`), whoever the caller is, live or late; nothing is
  stored and the hold stays `HELD`, so the agent can report again with the block. A `failed` or
  `unknown` report needs no block. The one way to `SPENT` without a block is a person: a report
  `unknown` (or a token that expired) leaves the execution `UNKNOWN`, and the resolution
  `confirmed_executed` counts the approved amount, with `reported: null` on the receipt until a
  late report arrives.
- **A late report after the hold is closed** (amendment **proposed** on 29/12/2026, needs
  maintainer approval; no code before it). A hold has one closing event, `SPENT` or `RELEASED`.
  When a person has resolved the execution, that event exists before the report. The report is
  stored and shown, and changes neither the day nor the month count of the wallet: the person's
  decision stands, and no event is rewritten (hard rule 3). `cost` items in the same report go to
  the cost budget exactly as today (ADR-007 §2.6); that is another ledger. Such a report raises the alert `x402_report_mismatch` in these two cases:
  - **the hold is `RELEASED`** and the report says money may have left: it is `succeeded` with an
    amount above zero, or it is `failed` or `unknown` and names a transaction (a non-null
    `external_action_id`, as in §2.5);
  - **the hold is `SPENT`** and the report carries the block, names the approved network, asset and
    wallet, and its amount is higher than the `counted_amount`.
  - The test is that the closing event exists when the report is stored. A report in time never
    meets it, since its hold closes after it. A release by rejection, cancellation, invalidation or
    an expired offer has no token, so no report can follow it.
  - The rule above, for another `pay_to`, `network`, `asset` or `payer`, applies as before. One
    report raises at most one alert.
  - The day and month counts are **not corrected**: they stay lower than the report, by the
    difference or, after a release, by the whole amount. The alert says so once; the person can
    lower the wallet's limits or turn on the kill switch. The receipt shows the
    case as state `released` with a non-null `reported`, or `spent` with `amount` in `mismatch`.
  - Rejected: counting the higher amount by itself. It would need a second closing event for one
    payment, or would let an agent's word replace a person's.

### 2.7 The receipt and the read routes

The receipt gains one additive, nullable block `x402` (null for every other type):

- `wallet`, `network`, `asset`, `pay_to`, `resource`, `amount` (atomic string), `amount_display`
  and `asset_symbol` (from the closed list);
- `limit`: the three limits and what was left of the day and month **after** this hold, from
  `limit_snapshot` (so a receipt does not change when a limit changes later);
- `counted_day`: the UTC day this amount counts in, which is the day of the hold, not of the
  payment (a payment held at 23:59 and paid the next day counts on the earlier day; the receipt
  says so);
- `state`: `held`, `spent` or `released`; `reported` (the block of §2.6 or null); `mismatch` (a
  list of field names, empty when equal);
- `note`: the fixed code `not_sent_by_levyrail`.

`evidence_level` is `self_reported` and verification is `NOT_CHECKED` in version 1 (D3); nothing
in this block can make a receipt read `VERIFIED` (hard rule 6).

New routes (C1 writes them, C3 owns the contract; all are **session** routes of a person of the
org, writes with CSRF; an agent key is `403 wrong_principal_kind`):

| Operation                | Does                                                                        |
| ------------------------ | --------------------------------------------------------------------------- |
| `GET /v1/wallets/limits` | the org's wallets: limits, and held and spent totals of today and the month |
| `PUT /v1/wallets/limits` | sets the limits of one wallet key (creates the row the first time)          |

Every total is an amount of at most 78 digits (issue #771, migration 0101). A hold that would bring
the month's count to 10^78 or more is refused as `wallet_limit_exceeded` (`per_month`), also with
no monthly limit set. A report above its hold is still recorded and counted (§2.6); should the
spent total pass 10^78 − 1 that way, the read states exactly 10^78 − 1, the stored events keep the
count, and the wallet admits no further hold that month.

New Problem codes at propose, each with the same status as `budget_exceeded` and never another
wallet's or tenant's figures: `wallet_not_registered`, `wallet_recipient_not_allowed`,
`wallet_limit_exceeded` (with `limit`: `per_payment`, `per_day` or `per_month`, and for the last
two how much is held by pending proposals).

### 2.8 What does not change

- The cost budget of LEV-004: no hold and no cost for the payment itself. The action's cost
  estimate stays what the customer states.
- The kill switch: it already refuses the propose and the token.
- `packages/x402-middleware` stays archived and is not imported.

## 3. Rejected

- **Putting payments in the cost budget ledger.** A payment is the customer's money moving, not a
  cost Levyrail meters; mixing them would break hard rule 7 and the meaning of every cost figure.
- **`packages/money` for token amounts.** Its unit is 1e-6 of a currency in 64 bits; a token
  amount is an integer of up to 256 bits in the token's own unit.
- **A limit per agent instead of per wallet.** The thing that runs out is the wallet; two agents
  of one wallet would each get the whole limit. Per-agent and per-host rules are the policy's job.
- **Reading the chain in version 1.** Decided by the founder (D3): after the debut, as a check
  `x402_settlement`; until then the receipt says `self_reported`.
- **Deleting a limit row to close a wallet.** With "no row → refused" it would work, but the
  history of who closed it would sit in another table only; zero limits keep one current row.

## 4. Effect on the hard rules

1. Rule 1: no JS `number`; `AtomicAmount` is `bigint` and never touches money or cost.
2. Rule 2: the org comes from the credential; default deny (no row → refused); RLS and same-org
   checks on all three tables.
3. Rule 3: hold, release and spend are written in the transaction of the step that causes them;
   all history is append-only.
4. Rule 4: amount, recipient, asset, wallet and resource (origin, path and the hash of the query,
   §2.3a) are in the snapshot hash.
5. Rule 5: unknown stays held; nothing is resent (Levyrail sends nothing at all).
6. Rule 6: `self_reported` only; never `VERIFIED`.
7. Rule 7: the cost block is untouched.
8. Rule 10: no key, no funds, no claim about the payment's legal or tax treatment.
9. Rule 16: every test uses tenants A and B with two wallets each, including the same address in
   both tenants.

## 5. Delivery

Spec §9, each a whole slice: (1) the pure package with the adapter and `AtomicAmount`, and C3's
contract block; (2) the migration with `wallet_hold`, `wallet_settle`, `set_wallet_limit` and the
propose check; (3) the report, expiry and resolution paths; (4) the receipt block and the two
routes. The web screen for limits is C2's. A wallet address is pseudonymous data of the customer:
the migration PR adds the tables to the erasure classes of ADR-010.
