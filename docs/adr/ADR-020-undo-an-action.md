# ADR-020 — Undo an action

- Status: **Proposed** (wave 2, undo)
- Date: 2026-12-13
- Ticket: wave 2 · hard rules 2, 3, 4, 5, 6, 7 and 16
- Agreed so far, on issue #278:
  - the meaning (an undo is a new action) and the split of the work, C3 7667911104;
  - the split, and "an undo always needs approval" as the proposed default for C4 to confirm,
    coordinator 7667927629.
- Amends: ADR-006 (a new column on `actions`), ADR-008 (the policy cannot ALLOW an undo), ADR-018
  (two receipt fields, §2.7). Code starts on 17/12, after this ADR merges (rule 8).
- Owners of the code that follows:
  - C1: the migration, the column, its checks and index, the database functions and their tests
    (§2, §4, §5 items 1–9).
  - C3: the reverse of each action type and what verifies it, the types with no undo, the route
    `POST /v1/actions/{id}/undo`, the contract and the receipt fields (§3, §5 items 10–).
  - C2 and C5: the button and the receipt view.

## 1. Context

A person who approved the wrong post, or approved the right post at the wrong time, wants it back.
Today they must undo it by hand in WordPress (or Slack, Notion, …), and the receipt keeps saying
"published" with nothing that links to the repair.

Levyrail cannot roll an action back in place:

- events are append-only and a receipt is never edited (rule 3; ADR-018 §3);
- the external system has already changed, so "back" is itself a mutating external call, which
  needs the same policy, approval, record-before-call, unknown-outcome and verification rules as
  any other (rules 4, 5, 6).

## 2. Decision (database and state, C1)

### 2.1 An undo is a new action

An undo is an ordinary row of `actions`, proposed, approved, executed and verified like any other,
with its own events, cost and receipt. It differs from a forward action in one column:

- `actions.undoes_action_id uuid NULL`: the action it reverses. Set at insert, never changed: the
  existing `actions_guard` trigger (0024) already refuses a change to any column but the statuses. Null for every forward action and for every row
  from before the column.

The undo copies from the original, and the database checks at insert that they are equal:
`org_id`, `agent_id`, `sandbox`, `execution_mode`, `target_kind`, and `site_id` when the original
has one. Its `type` is the reverse type named in §3 for the original's type (the database checks
only that it is not null; the mapping is the adapter's, §3).

Tenant (rule 2): `undoes_action_id` is a parent reference, so it gets the same-org trigger
(`check_refs_same_org`, after 0110 without the parent-org exception). The original is found by
id **under the caller's RLS**, from the credential: an action of another org, or of a client org
seen from its agency, is "not found", never "not undoable".

### 2.2 What can be undone

An undo may be proposed only if the original, read `FOR UPDATE` in the same transaction:

1. has `execution_status = 'SUCCEEDED'`;
2. is not itself an undo (`undoes_action_id IS NULL`): undoing an undo is a new forward action,
   not a chain (v1);
3. is of a type that has a reverse (§3); otherwise the function raises and the API answers
   `409 not_undoable`;
4. has no live undo (§2.3).

The verification status of the original does not matter: a `FAILED` or `UNKNOWN` verification
still means the executor reported a change, and the undo verifies its own result independently
(rule 6). A `FAILED`, `UNKNOWN` or never-started execution cannot be undone: there is nothing known
to reverse, and for `UNKNOWN` rule 5 sends it to manual review first.

### 2.3 At most one live undo per action

A **live** undo is one that is still pending, or that ran and may have changed the target:

- `authorization_status IN ('PENDING', 'AUTHORIZED')` **and** `execution_status <> 'FAILED'`.

So an undo that was rejected, denied, expired, cancelled or invalidated, or whose execution FAILED
(known outcome, nothing changed), frees the original for a new undo. An undo that SUCCEEDED or is
UNKNOWN stays live for ever: the first means "already undone", the second blocks a second undo
until a person resolves it (rule 5: never a blind retry, here in the form of a second reverse
call).

The database enforces it with a partial unique index:

```sql
CREATE UNIQUE INDEX actions_one_live_undo
  ON actions (undoes_action_id)
  WHERE undoes_action_id IS NOT NULL
    AND authorization_status IN ('PENDING', 'AUTHORIZED')
    AND execution_status <> 'FAILED';
```

The index, not a check-then-insert, decides between two concurrent proposals: the second one fails
with a unique violation, which the API maps to `409 undo_exists`.

### 2.4 Approval

An undo always needs a person's approval in v1:

- At insert, a trigger refuses an undo with `policy_decision = 'ALLOW'`. The policy evaluation
  turns ALLOW into REQUIRE_APPROVAL for an undo; DENY stays DENY (a policy may forbid undo of a
  type, and the kill switch applies as to any action).
- The approver needs the same role as for any approval (ADR-017 §2.6: owner, admin or approver of
  the action's own org).
- The approval is bound to the undo's own snapshot hash (rule 4). The snapshot includes
  `undoes_action_id`, the original's snapshot hash and the target's state read at propose (§3), so a
  change to the target between propose and dispatch INVALIDATES the undo like any action.

### 2.5 Execution and unknown outcome

The undo goes through the existing dispatch path: the attempt is recorded before the call, an
unknown outcome is reconciled read-only, and otherwise the undo stays `UNKNOWN` for manual review
(rule 5). Nothing here is new; §2.3 adds that an `UNKNOWN` undo also blocks a second undo.

### 2.6 Cost and limits

- The undo has its own estimated, reserved, metered and reconciled cost (rule 7), under the same
  budget and the same rules as a forward action; v1 has no exception for undo.
- The original's cost is not changed, refunded or reversed: it was incurred. No allocation or
  settlement of the original is touched.
- No undo moves money: types that moved money have no reverse (§3), so an undo never touches a
  wallet limit, and nothing "gives back" room under a wallet limit.

### 2.7 Receipts and events

- The undo's receipt carries `undoes: <original action id>`, part of its signed body (ADR-018 needs
  the field added; C3 writes the contract change in §3).
- The original's receipt is not edited. `undone_by: <undo action id>` is the id of the original's
  undo whose execution `SUCCEEDED`, if there is one (by §2.3 at most one). It is read at request
  time, so it appears as a link next to the receipt and is **not** part of the original's already
  signed body. (Whether a new `receipt_version` of the original should carry it signed is a
  question for C4 at the gate: proposal no, because the original's state did not change.)
- Every state change of the undo is an `action_events` row in the same transaction as the change
  (rule 3), as for any action. Proposing an undo writes no event on the original.

## 3. The reverse of each action type, the types with no undo, the API (C3)

_C3 fills in this section in this PR: per action type, the reverse type, what is read at propose,
what the independent read-back checks (rule 6), the types with no undo and why, the route, its
errors (`409 not_undoable`, `409 undo_exists`, `404`), and the contract and receipt changes._

## 4. Effect on the hard rules

| Rule            | Effect                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 2 tenant        | The original is found under the caller's RLS; same-org trigger on `undoes_action_id`; copied scope columns checked equal. |
| 3 events        | Nothing rolled back; the undo is a new action with its own events.                                                        |
| 4 approval      | Always approval in v1; bound to the undo's snapshot, which includes the target state read at propose.                     |
| 5 unknown       | An UNKNOWN original cannot be undone; an UNKNOWN undo blocks a second one.                                                |
| 6 verified      | The undo is verified by its own independent read (§3).                                                                    |
| 7 cost          | Own cost; the original's cost never changes.                                                                              |
| 16 multi-tenant | Every test uses two orgs and two sites.                                                                                   |

## 5. Acceptance tests (two tenants, two sites)

Database (C1):

1. An undo of a SUCCEEDED action of the caller's org is accepted and stores `undoes_action_id`.
2. An undo naming an action of another org, or of a client org from its agency, fails as not
   found (RLS) and, inserted directly, as `cross-tenant reference: undoes_action_id`.
3. An undo whose `agent_id`, `sandbox`, `execution_mode`, `target_kind` or `site_id` differs from
   the original's is refused.
4. An undo of a FAILED, UNKNOWN, NOT_STARTED or QUEUED action is refused; so is an undo of an undo.
5. Two live undos of one action cannot both exist, also when proposed concurrently (the second gets
   a unique violation).
6. After an undo is rejected, expired, invalidated or its execution FAILED, a new undo is accepted;
   after it SUCCEEDED or is UNKNOWN, a new undo is refused.
7. An undo with `policy_decision = 'ALLOW'` is refused.
8. `undoes_action_id` cannot be changed after insert.
9. Proposing an undo writes no event and changes no column of the original; the original's
   allocations and settlements are unchanged after the undo is executed.

API and adapters (C3): §3 adds its own.

## 6. Expected migrations and PRs (rule 11)

1. C1: migration (column, same-org trigger, scope-equality and ALLOW triggers, partial unique
   index) with tests 1–8.
2. C1: database function `propose_undo` (or an extension of the propose path) with the checks of
   §2.2 and test 9.
3. C3: contract and route; C2/C5: UI.
