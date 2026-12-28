# ADR-004d — An owner settles a held cost and clears a budget block

- Status: **proposed (28/12/2026); needs maintainer approval.** No code before that.
- Amends: ADR-004a §4 (who clears a block), ADR-004b §3 (what `not_charged` does when something was
  metered), `docs/api-spec-v1.md` §4.4 and §4.7 (three new operations).
- Read with: ADR-007 §2.6 (reports and overage), ADR-014 §2.2 (the sandbox budget)

## 1. Context

Two states of a budget last until a person decides, and the product has no way to decide:

- **A held cost.** An action whose cost was never reported keeps its full hold (`PENDING`). It counts
  against the budget in every later month. The function for the decision exists
  (`operator_settle_unknown`, ADR-004b §3); no route calls it.
- **A block.** A report above the action's estimate blocks the budget of that currency for the whole
  org (ADR-004a §4). Nothing clears it, also not the next month.

Both are right as a first answer: nothing is guessed, and nothing passes silently. Without a second
answer they stop the org's agents until someone changes the database by hand.

## 2. Decision

### 2.1 Who

A person with the role `owner`, signed in to the dashboard (session and CSRF). Never an API key, an
agent, a timer or Levyrail itself. The org comes from the session (hard rule 2). A person of another org
gets `404`.

### 2.2 Three operations

1. **`GET /v1/budget/held`**: the holds that wait for a person, oldest first, in pages: the action's id
   and type, the held amount and currency, what was metered so far, since when, `sandbox`, and a closed
   reason: `no_cost_reported` or `usage_held_elsewhere` (ADR-007 §2.6). An action whose execution is
   still open is not listed: its report, or its token's expiry, comes first.
2. **`POST /v1/budget/held/{action_id}/settle`**: `{ "decision": "not_charged" | "charged_at_cap",
"note" }`. The two decisions of ADR-004b §3, by the same function. The note follows the rule of the
   resolution's note (§4.7). The same decision again is a `200` with the same answer; another decision
   on a settled hold is `409 hold_not_pending`.
3. **`POST /v1/budget/unblock`**: `{ "currency", "sandbox", "blocked_at", "note" }`. `blocked_at` is the
   time the person saw. If the budget is not blocked, or was blocked at another time, the answer is
   `409 version_conflict` and nothing changes, so a block nobody has read is never cleared.

`GET /v1/budget` gains `blocked_at` (null when not blocked). It is additive.

### 2.3 What clearing a block does not do

- **It does not raise or reset anything.** The overage stays in `spent`. If `spent + held` has reached the
  limit, the next proposal is `budget_exceeded`.
- **The next overage blocks again,** in the same transaction as today.
- **A block is not cleared by the start of a month.** A report above its estimate says that an estimate
  is wrong; a new month does not mend it.

### 2.4 `not_charged` when part of the cost was metered

A hold can be `PENDING` and already have metered items (ADR-007 §2.6, amendment, point 2). Then
`not_charged` means that **the rest** was not charged: the operation becomes `METERED` at the exact sum of
its metered entries, reason `operator_not_charged`. With no metered entry it becomes `RELEASED`, as
today. So `RELEASED` keeps its one meaning, nothing was spent, and no reader of a receipt, a report or an
evidence pack changes (hard rule 7).

### 2.5 The record

- A settlement writes its `cost_events` row, with the person as the actor, as today.
- A block and its clearing each write one row in a new append-only table `budget_events` (budget, `blocked`
  or `unblocked`, reason, the operation that caused a block, the person and note of a clearing), in the
  transaction of the change (hard rule 3). RLS by org, a same-org check of the references, no update and
  no delete.
- The receipt of the settled action shows the result as it does today. Its cost basis says that a person
  decided it. A block is not on any receipt.

## 3. Not decided here

- **Whether one agent's overage should block only that agent** (the wider question of a shared budget).
  This ADR gives the way out; it keeps the reach of the block.
- **A tolerance** below which an overage does not block.
- **Changing the budget's limit** in the product.

## 4. Alternatives

- **A hold ends by itself after some days.** Rejected: it would turn an unknown cost into "not spent" by
  a guess (hard rules 5 and 7).
- **`not_charged` always releases, and every reader learns that a released line can have a metered part.**
  Rejected: four readers change, and a word that now means one thing would mean two.
- **An admin or a key with a scope may decide.** Rejected for now: whoever clears the stop should be the
  one who answers for the money. Adding a role later is easy, taking one away is not.

## 5. Tests (two orgs, two agents each, and the sandbox budget)

1. An action whose token ended with no report holds the whole budget; after `not_charged` the next proposal
   passes; after `charged_at_cap` the budget has spent the cap. The other org's budget never changes.
2. A person of another org, an admin, a key and an agent key each get their refusal, and nothing changes.
3. A hold whose execution is open is not listed and cannot be settled.
4. A hold with 49 999 metered and `not_charged` becomes `METERED` at 49 999, and the receipt, the monthly
   report and the evidence pack show it.
5. An unblock with the time of an earlier block is refused. A new overage after an unblock blocks again.
6. Two owners settle at once, with different decisions: one wins, the other gets `409`.
7. A settle and a late report at once: exactly one of them sets the cost.
8. Every change has its event in the same transaction; a failed event leaves the state as it was.

## 6. Order of work

Each step is its own PR: (1) one migration: `budget_events`, `unblock_budget`, §2.4 in
`operator_settle_unknown`, the read of §2.2; (2) contracts, OpenAPI and spec; (3) the three routes;
(4) the dashboard: the list, the two decisions with what each means, and the block with its cause.
