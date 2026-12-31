# ADR-004d — An owner settles a held cost and clears a budget block

- Status: **Accepted** (accepted by the maintainer, 31/12/2026). Proposed on 28/12/2026.
- Amends: ADR-004a §4 (who clears a block), ADR-004b §3 and ADR-007 §2.6, amendment of 27/12/2026, point
  5 and acceptance (f) (what the two decisions do when something was metered), `docs/api-spec-v1.md`
  §4.7, the cost paragraph (new operations).
- Read with: ADR-007 §2.6 (reports and overage), ADR-014 §2.2 (the sandbox budget)

## 1. Context

Two states of a budget last until a person decides, and the product has no way to decide:

- **A held cost.** An action whose cost was never reported keeps its full hold (`PENDING`). It counts
  against the budget in every later month. The function for the decision exists
  (`operator_settle_unknown`, ADR-004b §3); no route calls it.
- **A block.** A report above the action's estimate blocks the budget of that currency for the whole
  org (ADR-004a §4). Nothing clears it, also not the next month.

What was metered on a held operation counts as spent, next to the full hold. The function as it is today
adds an entry of the full hold for "charged at the cap", so `cap + m` would count when `m` was already
metered. No route calls it; §2.4 corrects it before one does.

Both are right as a first answer: nothing is guessed, and nothing passes silently. Without a second
answer they stop the org's agents until someone changes the database by hand.

## 2. Decision

### 2.1 Who

A person with the role `owner`, signed in to the dashboard (session and CSRF). Never an API key, an
agent, a timer or Levyrail itself. The org comes from the session (hard rule 2). A person of another org
gets `404`, an admin `403 insufficient_role`. The database admits an owner or an admin for a cost event
(0111); the two functions that settle and clear check for the owner themselves, so the route is not the
only lock.

### 2.2 Three operations

1. **`GET /v1/budget/open`**: what waits for a person, in the real and the sandbox budgets of every
   currency.
   - `blocks`: each block now in force: `block_id`, currency, `sandbox`, since when, reason, and the
     operation that caused it with its action (each null when there is none, or when the block is older
     than this ADR).
   - `held`: the held costs, oldest first, in pages: `operation_id`, the action's id and type (null for a
     generation step, which has no action), the held amount, what was metered so far, since when,
     `sandbox`, and a closed reason: `no_cost_reported` or `usage_held_elsewhere`. An action whose
     execution is still open is not listed: its report, or its token's expiry, comes first. A generation step
     is listed one hour after its call started: until then the call may still bring its usage.
2. **`POST /v1/budget/held/{operation_id}/settle`**: `{ "decision": "not_charged" | "charged_at_cap",
"note" }` (§2.4). The note follows the rule of the resolution's note (spec §4.7).
   - The same decision again is a `200` with the stored answer.
   - Another decision, or a cost that a late report has set meanwhile, is `409 cost_already_settled`.
   - An execution that is still open, or a generation step within that hour, is `409 execution_open`. The
     database function refuses both, not only the route.
3. **`POST /v1/budget/blocks/{block_id}/clear`**: `{ "note" }`. It clears that one block. If it is cleared
   already, the answer is a `200` with the stored clearing. A budget can have several blocks: every overage
   writes its own, also while the budget is blocked. The budget is open again when the last one is
   cleared, so an overage nobody has read is never cleared with another.

The two `409` codes are new in the problem registry. `GET /v1/budget` does not change.

### 2.3 What clearing a block does not do

- **It does not raise or reset anything.** The overage stays in `spent` of its month. If `spent + held` has reached the
  limit, the next proposal is `budget_exceeded`.
- **The next overage blocks again,** in the transaction of its report, as today.
- **A block is not cleared by the start of a month.** A report above its estimate says that an estimate
  is wrong; a new month does not mend it.

### 2.4 The two decisions when part of the cost was metered

A hold can be `PENDING` and already have metered entries (ADR-007 §2.6, amendment, point 2). Let `m` be
their exact sum and `cap` the hold.

| Decision         | `m` = 0                                | `m` > 0                                                                |
| ---------------- | -------------------------------------- | ---------------------------------------------------------------------- |
| `not_charged`    | `RELEASED`, as today                   | `METERED` at `m`: the **rest** was not charged                         |
| `charged_at_cap` | an entry of `cap`, `METERED`, as today | an entry of `cap - m` when that is above 0, `METERED` at `max(cap, m)` |

- So `RELEASED` keeps its one meaning, nothing was spent, and the cap is never added to what was already
  metered (hard rule 7).
- `not_charged` with `m` > 0 has a new reason, `operator_rest_not_charged`. The guard of the cost events
  learns it: it asks for metered entries of the operation, from any transaction. For
  `operator_charged_at_cap` it asks for an entry of exactly `cap - m`, or for none when `m` is at least
  `cap`. `cap - m` is stored as an exact fraction, not rounded (ADR-004b).
- When `m` is above `cap`, the report has already written the overage entry and blocked the budget (0196).
  The settlement only sets `over_estimate`, which waited for it. It does not block a second time: an owner
  who cleared that block has seen this overage.
- **What readers show:** after `operator_rest_not_charged` every amount is one the agent reported, so the
  basis stays `customer_reported`. The monthly report counts the new reason as self-reported. With an
  entry of the person's decision the basis is `operator_decision`, as today.

### 2.5 The record

- A settlement writes its `cost_events` row, with the person as the actor, as today.
- A block and its clearing each write one row in a new append-only table `budget_events` (budget, `blocked`
  or `cleared`, reason, the operation that caused a block; for a clearing, the block it clears, the person
  and the note), in the transaction of the change (hard rule 3). `block_id` is the id of the `blocked` row.
  Both places that block a budget today write it (the cost-event trigger and the held report of 0196). The
  migration writes one row for each budget that is blocked at that time. RLS by org, a same-org check of
  the references, no update and no delete.
- A block is not on any receipt.

## 3. Not decided here

- **Whether one agent's overage should block only that agent** (the wider question of a shared budget).
  This ADR gives the way out; it keeps the reach of the block.
- **A tolerance** below which an overage does not block.
- **Changing the budget's limit** in the product.

## 4. Alternatives

- **A hold ends by itself after some days.** Rejected: it would turn an unknown cost into "not spent" by
  a guess (hard rules 5 and 7).
- **`not_charged` always releases, and every reader learns that a released line can have a metered part.**
  Rejected: every reader changes, and a word that now means one thing would mean two.
- **An admin or a key with a scope may decide.** Rejected for now: whoever clears the stop should be the
  one who answers for the money. Adding a role later is easy, taking one away is not.

## 5. Tests (two orgs, two agents each, and the sandbox budget)

1. An action whose token ended with no report holds the whole budget; after `not_charged` the next proposal
   passes; after `charged_at_cap` the budget has spent the cap. The other org's budget never changes.
2. A person of another org, an admin, a key and an agent key each get their refusal, and nothing changes.
3. A hold whose execution is open is not listed and cannot be settled.
4. The four cells of §2.4, and `m` above `cap`: the operation, `spent` and `held` of the budget, the receipt,
   the monthly report and the evidence pack all show the same amount and the right basis. With `m` above
   `cap`, `over_estimate` is set, and a budget whose block was cleared before stays clear. The cell of
   `charged_at_cap` with `m` > 0 is red with today's function.
5. Two overages make two blocks; clearing one leaves the budget blocked. A new overage after a clearing blocks again. A
   budget that was blocked before the migration can be cleared.
6. A held generation step can be settled after its hour, and not before.
7. Two owners settle at once, with different decisions: one wins, the other gets `409`.
8. A settle and a late report at once: exactly one of them sets the cost.
9. Every change has its event in the same transaction; a failed event leaves the state as it was.

## 6. Order of work

Each step is its own PR: (1) one migration: `budget_events` with its two writers, the clearing, §2.4 in
`operator_settle_unknown` and in the guard of the cost events, the monthly report's reason; (2) contracts, OpenAPI and spec; (3) the three routes;
(4) the dashboard: the list, the two decisions with what each means, and the block with its cause.
