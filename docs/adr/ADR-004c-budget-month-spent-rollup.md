# ADR-004c — A budget's spent of the month as a running total

- Status: proposed (C1, 13/12/2026; issue #745 item 4)
- Amends: ADR-004b §2 (how the reserve step finds spent). Spent itself and the rules behind it do
  not change: same entries, same month, same floor at 0.
- Code: after 16/12 14:00, one migration PR by C1 (§6). No API, contract or receipt change.

## 1. Context

The reserve step (`check_reservation_start`, 0055) computes the month's spent of a budget on every
new hold. The scan starts from every reservation the budget has ever had
(`cost_reservations_budget_idx`) and joins that budget's cost entries, then keeps those in the
current UTC month. It runs while the transaction holds `budgets … FOR UPDATE`. So its cost grows
with the **budget's lifetime**, and every reserve, usage write and settlement on that budget waits
behind it.

Measured on local PostgreSQL 16 at main ff40acf2 (#745 7675116109). Each point is the median of 15
real reserves, with N earlier reservations of the same budget, each with one metered entry this
month:

| N       | median   | p90      |
| ------- | -------- | -------- |
| 0       | 3.3 ms   | 4.4 ms   |
| 10 000  | 36.2 ms  | 42.4 ms  |
| 50 000  | 177.8 ms | 187.5 ms |
| 100 000 | 405.3 ms | 464.5 ms |

At 100 000 actions on one budget, which a busy customer reaches within months, one budget allows
about 2.5 reserves a second. The beta load run (LEV-018, fresh budgets, about 3 000 holds each) is
not affected.

## 2. Decision

### 2.1 A running total per budget and UTC month

A new table holds, for each budget and UTC month, the spent that the scan of 0055 would compute
before the floor at 0:

```sql
CREATE TABLE budget_month_spent (
  org_id     uuid NOT NULL REFERENCES organizations(id),
  budget_id  uuid NOT NULL REFERENCES budgets(id),
  month      date NOT NULL,           -- the first day of the UTC month
  spent_num  numeric NOT NULL,        -- a canonical rational, as cost_entries (rationalChecks)
  spent_den  numeric NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (budget_id, month),
  CHECK (month = date_trunc('month', month)::date)
);
```

- Amounts are exact rationals, like `cost_entries` (rule 1). They are never `float`, and are
  never rounded here. The floor at 0 stays in the reserve step (issue #745 item 2), because
  spent may go below 0 in the table when credits are recorded.
- It is a **projection**, not an event: one row per budget and month, changed in place by the
  database only. The events stay the append-only `cost_entries` and `cost_events` (rule 3), and the
  table can always be rebuilt from them (§2.4).

### 2.2 Kept by the entry's own transaction

An `AFTER INSERT` trigger on `cost_entries` (`cost_entries_month_spent`, SECURITY DEFINER, pinned
search_path) changes the row of the entry's budget and month in the same transaction as the entry
(rule 3). The budget is the one of the operation's reservation. An entry whose operation has no
reservation changes nothing, as in the scan, which only reaches entries through a reservation. The
month is the UTC month of the entry's `occurred_at` (stamped by the database since 0054).

For an entry `e` of operation `o` in month `m`, the change `Δ` is:

| `e.kind`     | `Δ`                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `adjustment` | `e.amount`                                                                                                  |
| `metered`    | `e.amount` if `o` has no `reconciled` entry in `m`, otherwise `0`                                           |
| `reconciled` | `e.amount` if `o` already has a `reconciled` entry in `m`; otherwise `e.amount − (sum of o's metered in m)` |
| `overage`    | `0`                                                                                                         |

The scan counts, for each operation and month, the adjustments plus either the reconciled entries
(if there is at least one) or the metered ones. Each row above changes that count by exactly `Δ`, so
the running total equals the scan after every insert. The trigger reads only `o`'s own entries,
through `cost_entries_operation_kind_source_key`, so its cost does not grow with the budget.

The row is written with `INSERT … ON CONFLICT (budget_id, month) DO UPDATE`. Every writer of
`cost_entries` already holds the budget `FOR UPDATE` before it writes (lock order budget →
reservation: 0054 at lines 140, 268 and 394; 0055 at lines 122, 179 and 243; 0056 at line 240). The
trigger takes the same lock again (`FOR UPDATE`, a no-op in the same transaction). Any future
writer that forgets the lock therefore still serializes on the budget, never on the rollup row first.

### 2.3 The reserve step reads one row

`check_reservation_start` replaces its scan with a read of `(b.id, m0)` from `budget_month_spent`.
A missing row means 0. It keeps everything else: one wall-clock instant `t` after the lock, the
month of `t`, the floor at 0, and `held` as today. `held` is still summed over the budget's
reservations. That sum also grows with the budget's lifetime, so it moves to the live holds only:
a partial index `cost_reservations (budget_id) WHERE status IN ('RESERVED', 'PENDING')`. Expired
`RESERVED` rows stay in that index until they are released, so the sweeper's release keeps it
small.

### 2.4 Backfill and drift

- **Backfill.** The migration first locks `cost_entries` and `cost_reservations` `IN SHARE MODE`.
  It then fills the table from the scan, for every budget and every month that has entries, and
  creates the trigger in the same transaction. No entry can land between the two.
- **The old scan becomes the oracle.** It is kept as `budget_month_spent_scan(budget uuid, month
date)`, SECURITY DEFINER, with EXECUTE for the operator role only. The function
  `budget_month_spent_drift()` (operator) returns every (budget, month) whose stored total differs
  from the scan. The ops snapshot (0046/0096) counts them as `budget_spent_drift`, which must be 0.
  This is a check, not a repair: a non-zero count is an incident, and no code ever rewrites the
  table automatically.

### 2.5 Tenancy

- `org_id` comes from the budget. A trigger checks it is the budget's org, and the two-tenant test
  covers it (rule 2).
- RLS: `levyrail_app` and `levyrail_worker` read the rows of `app_org_visible(org_id)`.
  `INSERT`, `UPDATE` and `DELETE` are revoked from every role except the table owner. The trigger
  function writes as owner.
- Erasure: the table holds only amounts, ids and dates, so erasure leaves it as is. The erasure gate
  does not apply.

### 2.6 What does not change

- Spent, held, the limit check and their error codes.
- The receipt and the API.
- `budget-read.ts` and the ops snapshot. Both may later read the table, in a separate PR with the
  same oracle test.

## 3. Effect on the hard rules

| Rule            | Effect                                                                                 |
| --------------- | -------------------------------------------------------------------------------------- |
| 1 money         | Exact rationals, never JS `number`. Rounding is unchanged and happens only at display. |
| 2 tenant        | `org_id` matches the budget's; RLS; no app writes; two-tenant test.                    |
| 3 events        | The total is a projection, changed in the entry's own transaction and rebuildable.     |
| 7 cost          | Same spent as before (oracle), so the reserve step decides exactly as before.          |
| 16 multi-tenant | Every test uses two orgs, two budgets and two sites.                                   |

## 4. Alternatives

- **(a) Drive the scan from the month's entries** with an index on `cost_entries (org_id,
occurred_at)`. It bounds the cost to one month, not the lifetime, but it stays linear within the
  month, which is where a busy budget spends most. It is kept as a fallback if this ADR is not
  accepted.
- **An append-only table of deltas, summed at reserve.** It keeps rule 3 literally, but the sum is
  linear in the month's entries again.
- **A cache outside PostgreSQL.** It would not be transactional with the entry. Rejected.

## 5. Acceptance tests (C1; real PostgreSQL; two orgs, two budgets, two sites)

1. **Oracle, as a property test.** Random sequences of `metered`, `reconciled`, `adjustment` and
   `overage` entries are written through the real write paths. They cover several operations, two
   UTC months (`occurred_at` across a month boundary by a fixed clock) and both orgs. After every
   write, the table equals `budget_month_spent_scan` for each budget and month, and
   `budget_month_spent_drift()` is empty.
2. A `reconciled` entry after metered ones replaces them in its month only. A second `reconciled`
   entry adds. A `metered` entry after a `reconciled` one adds nothing.
3. Credits take the total below 0. The reserve step still floors spent at 0 (the #745 item 2 test
   stays green unchanged).
4. An entry of an operation with no reservation changes no row.
5. Tenant: B cannot read A's rows. No app or worker role can insert, update or delete a row. A row
   whose `org_id` is not its budget's is refused.
6. Backfill: a database with entries written before the migration has, after it, exactly the
   oracle's totals.
7. Concurrency: two reserves and one usage write on one budget in three sessions end with the
   oracle's totals and no deadlock.
8. Every existing budget, reservation and cost test passes unchanged (rule 9).

Not in CI: the #745 benchmark, rerun on the PR, must show the reserve step at 100 000 earlier
reservations within 2× its time at 0.

## 6. Plan (rule 11)

1. C1, migration 00NN: the table, RLS, the trigger, the backfill, the oracle and drift functions,
   the reserve step reading the table, and the partial index, with tests 1–8. Around 300
   hand-written lines. If it is larger, the reserve-step switch moves to a second PR, and the first
   PR proves equality only.
2. Later and optional: `budget-read.ts` and the ops snapshot read the table, plus the drift count in
   the snapshot.

## 7. Open question (C4 at the gate)

- Should the drift check also run in CI's tests/critical, as a database-wide invariant after the
  full suite, or only in the ops snapshot? Proposal: both.
