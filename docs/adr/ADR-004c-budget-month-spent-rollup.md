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
CREATE TABLE budget_spent_months (
  org_id     uuid NOT NULL REFERENCES organizations(id),
  budget_id  uuid NOT NULL REFERENCES budgets(id),
  month      date NOT NULL,           -- the first day of the UTC month
  spent_num  numeric NOT NULL,        -- a reduced rational (gcd), num may be below 0
  spent_den  numeric NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (budget_id, month),
  CHECK (extract(day FROM month) = 1),
  CHECK (spent_den > 0)
);
```

- Amounts are exact rationals, like `cost_entries` (rule 1). They are never `float`, and are never
  rounded here. The upsert reduces by gcd. The table does **not** copy
  `cost_entries_amount_canonical`'s bigint bound: a month's sum may exceed it, and a usage write
  must never fail because of the total. The floor at 0 stays in the reserve step (issue #745 item
  2), because spent may go below 0 in the table when credits are recorded.
- It is a **projection**, not an event: one row per budget and month, changed in place by the
  database only. The events stay the append-only `cost_entries` and `cost_events` (rule 3), and the
  table can always be rebuilt from them (§2.4).

### 2.2 Kept by the entry's own transaction

A **statement-level** trigger on `cost_entries`
(`AFTER INSERT … REFERENCING NEW TABLE AS ins FOR EACH STATEMENT`, `cost_entries_month_spent`,
SECURITY DEFINER, pinned search_path) changes the rows of the touched budgets and months in the same
transaction as the entries (rule 3). The budget is the one of the operation's reservation: there is
at most one (`cost_reservations_operation_id_unique`, 0019), and its budget never changes
(`guard_cost_rows`, 0054). **An entry whose operation has no reservation is refused**
(`check_violation`). The scan reaches entries only through a reservation, so such an entry would be
counted later, once a reservation appears, while the total skipped it. No real path writes one:
`stamp_cost_rows` lets an `adjustment` through whatever the operation's status, so the refusal
closes that gap. The month is `date_trunc('month', occurred_at AT TIME ZONE 'UTC')::date`, whatever
the session's time zone. `occurred_at` has been stamped by the database since 0054.

**What the trigger computes.** Let `c(o, m)` be an operation's contribution to a month, as the scan
counts it: its adjustments plus its reconciled entries if it has any in `m`, else its metered
entries (`overage` never counts). For each `(o, m)` touched by the statement, the trigger adds
`Δ = c(o, m) over all of o's entries − c(o, m) over o's entries not in ins` to the row of o's budget
and month `m`. This is correct for any batch, including one statement with several entries of one
operation. A row-level trigger is not: an `AFTER ROW` trigger fires at the end of the statement and
sees every row of it, so two `reconciled` rows inserted together would each see the other as
"already there", and the metered sum would never be subtracted (C4's review of be066e8b). Every
writer on main inserts one row per statement today. The total is an invariant for every future
writer anyway.

For a single entry `e` of operation `o` in month `m`, that `Δ` is (the explanation, not the code):

| `e.kind`     | `Δ`                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `adjustment` | `e.amount`                                                                                                  |
| `metered`    | `e.amount` if `o` has no `reconciled` entry in `m`, otherwise `0`                                           |
| `reconciled` | `e.amount` if `o` already has a `reconciled` entry in `m`; otherwise `e.amount − (sum of o's metered in m)` |
| `overage`    | `0`                                                                                                         |

Each row above changes `c(o, m)` by exactly `Δ`, so the running total equals the scan after every
insert. `stamp_cost_rows` (0054) accepts `metered` only while the operation is PENDING and
`reconciled` only while it is METERED, so a metered entry never follows a reconciled one. An
operation metered in one month and reconciled in the next gets the full reconciled amount in the
later month, because its metered sum there is 0, exactly as the scan counts it. The trigger reads
only `o`'s own entries, through `cost_entries_operation_kind_source_key`, so its cost does not grow
with the budget.

The row is written with `INSERT … ON CONFLICT (budget_id, month) DO UPDATE`. Every writer of
`cost_entries` already holds the budget `FOR UPDATE` before it writes, in the lock order budget →
reservation: `record_usage` and `record_reported_usage` (0054, lines 268 and 394, the latter also
reached through `report_execution_result`, 0056), the settlement paths of 0055 (lines 179 and 243)
and 0056 line 240. **That lock order stays required of every future writer.** The trigger takes the
budget lock again (`FOR UPDATE`, a no-op in the same transaction). It does not rescue a writer that
takes the reservation first, because such a writer could deadlock with `apply_cost_event`, which
locks budget → reservation. The review of a new writer checks this.

### 2.3 The reserve step reads one row

`check_reservation_start` replaces its scan with a read of `(b.id, month)` from
`budget_spent_months`, where `month` is `date_trunc('month', t AT TIME ZONE 'UTC')::date`. A missing
row means 0. It keeps everything else: one wall-clock instant `t` after the lock, the floor at 0,
and `held`.

The read is guarded against stale snapshots (amended with step 2 of §6, migration 0113). The step
inserts the row at 0 if it is missing (`ON CONFLICT DO NOTHING`) and reads it `FOR SHARE`, after
the budget lock, in the entry writers' order (budget, then month row). Entry writers lock the budget
row but do not write it, so ADR-004a's no-op budget write alone does not stop a REPEATABLE READ or
SERIALIZABLE caller whose snapshot predates an entry's commit from counting a stale total. The old
scan had the same gap. Now such a caller fails with a serialization error: the insert raises it
whenever the row's latest version is not visible to the snapshot, whether that entry created or
updated the row. `FOR SHARE` raises it too on a row updated after the snapshot (`FOR KEY SHARE`
would not, since entry writers change only non-key columns), a second guard if the insert is ever
skipped. Under READ COMMITTED the read sees the latest commit, as before. A reserve may leave a row
at 0 for a month with no entries, which the drift check counts as equal (a missing row is 0).

`held` today is a `FILTER` over **every** reservation of the budget, so it also grows with the
lifetime. It becomes a `WHERE budget_id = b.id AND status IN ('RESERVED', 'PENDING')` with the same
filter on expiry. The existing `cost_reservations_budget_idx (budget_id, status)` serves it, so it
reads only rows still in those two statuses. Those are not bounded by time: nothing releases an
expired `RESERVED` hold in general (`expire_action`, 0053, covers only an action nobody executed,
and the ops snapshot counts `reservations_expired_unreleased`), and a `PENDING` hold stays until an
operator decides. A budget with many such rows is an operational problem that the ops snapshot
already shows. Its cost here is measured by the second benchmark of §5. A sweeper for expired holds
is out of scope.

### 2.4 Backfill and drift

- **Backfill.** The migration is safe to rerun: it runs in one transaction, and a failure rolls all
  of it back. _Amended at the code PR (independent review, finding B1):_ writers take the cost
  tables in more than one order (a reserve: reservation, then budget; a usage write: budget,
  reservation, entry; a signup: organization, then budget), and writers lock budget and
  organization rows, so no fixed lock order is deadlock-free (before the final review's S1 the
  backfill's foreign-key checks also locked rows; the keys are now added after the fill). Before any DDL the migration takes
  every table lock it needs, `organizations` SHARE ROW EXCLUSIVE, `budgets` EXCLUSIVE,
  `cost_reservations` SHARE and `cost_entries` SHARE ROW EXCLUSIVE, each with `NOWAIT`, in tries: a
  try that fails rolls back what it took (a subtransaction), the next starts after a short pause, up
  to 100 tries (about 10 s). The migration never waits on a lock before it holds all four, and after
  that it only touches tables it holds; the only row locks it takes are on `budget_spent_months`
  rows it creates, because the table's foreign keys are added after the fill (validated by one
  anti-join, as the owner of both tables, with no row locks; final review, finding S1: before, the
  fill's foreign-key checks took `FOR KEY SHARE` on organization rows, which a writer's `FOR UPDATE`
  could hold). So it is never part of a wait-for cycle: no writer can be a deadlock victim, whatever
  earlier migrations of the same run still hold (the migrator runs every pending migration in one
  transaction; delta review, finding B1'). A writer that waits on such an earlier lock waits until
  the run commits or fails (at most about 10 s, or its own `lock_timeout`). A busy database fails
  the deploy ("stayed busy"), which is safe to rerun. If earlier migrations were pending in the same
  run and their locks keep a writer holding a budget, retrying cannot succeed: they are then
  deployed without 0112 first. It then checks that no stored entry lacks a reservation (and stops if
  one does), fills the table from the raw oracle for every budget and month that has entries, and
  creates the trigger, all in the same transaction, so no entry can land between the fill and the
  trigger.
- **The old scan becomes the oracle.** 0096 already has the same scan as
  `budget_month_spent(budget, at)`, floored at 0. It is split:
  `budget_month_spent_raw(budget, month date)` returns the value before the floor (the drift check
  needs it, since credits may take it below 0), and `budget_month_spent` becomes the floor of the
  raw value, with unchanged results for its callers. Both have EXECUTE for the operator and ops
  roles only, as today. The function `budget_month_spent_drift()` (operator) returns every (budget,
  month) whose stored total differs from the raw scan. The ops snapshot (0046/0096) counts them as
  `budget_spent_drift`, which must be 0. This is a check, not a repair: a non-zero count is an
  incident, and no code ever rewrites the table automatically.

### 2.5 Tenancy

- `org_id` comes from the budget. A trigger checks it is the budget's org, and the two-tenant test
  covers it (rule 2).
- RLS: `levyrail_app` and `levyrail_worker` read the rows of `app_org_visible(org_id)`. `INSERT`,
  `UPDATE` and `DELETE` are revoked from every role except the table owner. The trigger function
  writes as owner.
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

- **(a) Drive the scan from the month's entries** with an index on
  `cost_entries (org_id, occurred_at)`. It bounds the cost to one month, not the lifetime, but it
  stays linear within the month, which is where a busy budget spends most. It is kept as a fallback
  if this ADR is not accepted.
- **An append-only table of deltas, summed at reserve.** It keeps rule 3 literally, but the sum is
  linear in the month's entries again.
- **A cache outside PostgreSQL.** It would not be transactional with the entry. Rejected.

## 5. Acceptance tests (C1; real PostgreSQL; two orgs, two budgets, two sites)

1. **Oracle, as a property test.** Random sequences of entries are written. `metered`, `reconciled`
   and `overage` go through the real write paths. `adjustment` entries, including credits below 0,
   are inserted as the table owner, because no function on main writes them yet. The sequences cover
   several operations, two UTC months (`occurred_at` across a month boundary by a fixed clock) and
   both orgs. After every write, the table equals `budget_month_spent_raw` for each budget and
   month, `budget_month_spent` is unchanged from before the migration (its floor), and
   `budget_month_spent_drift()` is empty.
2. A `reconciled` entry after metered ones replaces them in its month only. A second `reconciled`
   entry adds. A `metered` entry after a `reconciled` one adds nothing.
3. Credits (owner-inserted adjustments below 0) take the total below 0. The reserve step still
   floors spent at 0 (the #745 item 2 test stays green unchanged).
4. An entry of an operation with no reservation is refused (an owner-inserted `adjustment`, the only
   kind `stamp_cost_rows` would let through), and the backfill stops on such a stored entry.
   - **4a.** With a session time zone other than UTC (e.g. `Pacific/Kiritimati`), an entry and a
     reserve near a month boundary use the UTC month.
   - **4b.** **Several entries in one statement:** one owner-inserted multi-row `INSERT` of two
     `reconciled` rows of one operation in a month that had only metered entries, and another of a
     `metered` and a `reconciled` row. The oracle holds after each.
5. Tenant: B cannot read A's rows. No app or worker role can insert, update or delete a row. A row
   whose `org_id` is not its budget's is refused.
6. Backfill: a database with entries written before the migration has, after it, exactly the
   oracle's totals.
7. Concurrency: two reserves and one usage write on one budget in three sessions end with the
   oracle's totals and no deadlock.
8. Every existing budget, reservation and cost test passes unchanged (rule 9).

Not in CI: the #745 benchmark is rerun on the PR. The reserve step with 100 000 earlier, released or
metered reservations must stay within 2× its time at 0. A second run with N expired, unreleased
`RESERVED` or `PENDING` holds measures `held` alone and is reported as it is.

## 6. Plan (rule 11)

1. C1, migration 00NN: the table (also in `schema.ts` and the drizzle snapshot), RLS, the trigger,
   the backfill, the raw oracle and the drift function, `budget_month_spent` as its floor, and the
   reserve step reading the table, with tests 1–8. Around 300 hand-written lines. If it is larger,
   the reserve-step switch moves to a second PR, and the first PR proves equality only.
2. Later and optional: `budget-read.ts` and the ops snapshot read the table, plus the drift count in
   the snapshot.

## 7. Decided at the gate

- The drift check runs in both places (C4, #1342 7676933347). C4 adds a tests/critical case that
  runs `budget_month_spent_drift()` after a mixed cost workload, once the migration is merged. Test
  1 stays the migration PR's own proof.
