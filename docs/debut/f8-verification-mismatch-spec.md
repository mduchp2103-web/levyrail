# LEV-021 (debut): the alert "reported done, but the read-back does not see it" (draft)

Status: **for C4's review** (F1 and two nits of the first read are in) (founder decision of 7/12, #278 7478468689, point 1). No code
before this is agreed (hard rule 8). Owner: C1 (database, worker, receipt builder). The message
text is C3's (`packages/notify`), the receipt contract is C3's, the web badge is C2's.
Read with: `docs/lev-013/spec.md` §5a (how a verification concludes), ADR-007 §2.5 and §2.8 (the
customer's report, the evidence level), `docs/debut/f4-anomaly-kill-switch-spec.md` §4 (alerts),
`docs/debut/f2-chat-approval-spec.md` §5 (delivery to Telegram, Slack and e-mail).

## 1. What this is

An agent says "done". Levyrail then reads the result back from the source with its own read-only
access. Today, when that read **contradicts** the claim, the receipt shows `verification: FAILED`
and nobody is told. This feature tells a person at once, and makes the contradiction a stored,
countable fact.

It adds no new judgement: the verifier decides `FAILED` exactly as it does today. It adds what
happens next.

## 2. The rule (version 1)

A **mismatch** is recorded for an action when, in one verification run:

1. the run concludes **`FAILED`**: at least one check has the result `fail`, which is positive
   evidence that the read finished and saw something else (lev-013 §5, ADR-001a). A run that ends
   `UNKNOWN` (timeout, no credential, the provider is down) is **not** a mismatch: "we could not
   look" is never reported as "it is not there" (hard rule 6);
2. and the action's execution is **`SUCCEEDED`** on somebody's word:
   - `claimed_by = 'report'`: a delegated action whose stored report has the outcome `succeeded`
     (the agent's or the customer's own word, ADR-007 §2.5);
   - `claimed_by = 'dispatch'`: a managed action whose dispatch recorded `succeeded` (the
     executor's answer, which hard rule 6 already says is not verification).

The check runs **when a verification run concludes**, and only then: for a delegated action the
stored report must already be `succeeded` at that moment. A report that arrives after a `FAILED`
run (should that order ever be possible for a delegated action) writes nothing in version 1: the
report path has no mismatch check, and none may be added there without the same database guard
(§3).

Nothing else is a mismatch in version 1. In particular a report `failed` whose read-back shows the
thing **was** done is not covered (open point 1).

## 3. What is stored

New append-only table **`verification_mismatches`**: `id`, `org_id`, `action_id` (unique: one
mismatch per action), `claimed_by` (`report` | `dispatch`), `failed_checks` (the names of the
checks that failed, from the plan's closed list; no evidence, no text), `verification_event_seq`
(the event of the run), `recorded_at`. Row-level security by org; a same-org check for the
action; no update, delete or truncate; no runtime role inserts it directly.

- **Written in the transaction of the run** (`recordVerification`): the result rows, the
  verification event, the mismatch row and its deliveries (§4) commit together or not at all (hard
  rule 3). The database refuses a mismatch row whose action is not `SUCCEEDED` + `FAILED` at that
  moment.
- **Once per action.** A later run of the same action does not write a second row or a second alert.
- **The row is history, not the current state.** A re-verification may pass later (ADR-007 §2.8;
  a read-back right after a publish can fail on a cache or CDN lag). The row stays, as the fact
  that at `recorded_at` the source contradicted the claim; it is never updated or deleted. What is
  true **now** is read from the latest run (§5). A "resolved" event is after the debut.
- **It holds ids and check names only**, so the erasure of LEV-010 keeps the row (it is in the
  "kept" class of the completeness test) and has nothing to redact.
- An erased org gets no new row: the verifier already stops at the marker (ADR-010 §2.4).

## 4. Who is told

- **Webhook:** one `outbox_events` row, type `action.verification_mismatch`, id
  `mismatch:<action id>`, body `{ action_id, claimed_by, failed_checks, recorded_at, receipt_url }`.
  Existing endpoints subscribed to `*` or to the type get it through the existing delivery.
  `receipt_url` is the **private** dashboard address of the receipt, which needs a signed-in
  person of the org: never a public or bearer link, because customers forward webhooks.
- **Telegram, Slack, e-mail:** the delivery table of feature 2 (f2 spec §5) gains the event
  `verification_mismatch` next to `anomaly_alert` and `kill_switch_on`; a `notification_settings`
  row chooses it. The delivery rules are those of f2 §5 unchanged (attempt recorded before the
  call, a timeout is `unknown` and is not resent, 5 tries within an hour). **This part ships with
  the core of feature 2**, which owns those tables; until then the webhook and the receipt carry
  the alert.
- The message is C3's: it names the action type, says "reported done, the read-back does not see
  it", says **when** ("at <time>": the alert is about that run, and a later run may differ), lists
  the failed checks by name and links the receipt. No payload and no evidence value.
- **No automatic kill switch in version 1** (open point 2). The existing `failure_burst` rule is
  not changed.

## 5. The receipt

One additive field: `verification.mismatch`: `{ claimed_by, recorded_at } | null`. It says what is
true of the **latest** run: not null exactly when a row exists **and** the receipt's
`verification.status` is `FAILED` (with `execution.status` `SUCCEEDED`). When a later run is no
longer `FAILED`, the field is `null` again and the receipt reads as that run reads; the row stays
as history (§3) and `listVerificationMismatches` still returns it, with the action's current
verification status beside it. So the builder can never emit a receipt its own contract refuses.
The contract (C3) adds the rule "not null only when `verification.status` is `FAILED` and
`execution.status` is `SUCCEEDED`".
The status `FAILED` and the evidence stay as they are; the field makes the contradiction explicit
for the web badge (C2: red, "Reported done, not found at the source") and for the monthly report
of feature 3, which counts mismatch rows per client (history: a mismatch that a later run cleared
still happened).

Read side for C2 and C3: `listVerificationMismatches(tx, { since, limit })` from `@levyrail/db`.

## 6. Tests (written first; real PostgreSQL; tenants A and B, two agents each)

1. Delegated, report `succeeded`, the read fails: one row `claimed_by = 'report'`, one outbox
   event, the receipt field set; B has nothing and reads nothing of A.
2. Managed, dispatch `succeeded`, the read-back fails: `claimed_by = 'dispatch'`.
3. The run ends `UNKNOWN` (timeout; no credential): no row, no event.
4. Report `failed` or `unknown`: no row whatever the read says.
5. A second failing run of the same action: still one row and one event.
6. The row, the event and the verification commit together: a failure injected after the insert
   leaves none of them, and the job is still claimable.
7. A runtime role cannot insert, update or delete a row; a row for an action that is not
   `SUCCEEDED` + `FAILED` is refused; a row naming another org's action is refused.
8. An erased org: no row is written; `erase_account` keeps existing rows and the completeness test
   lists the table.
9. A run fails (row, event, receipt field set), then a later run of the same action passes: the row
   is unchanged, no second event, the receipt's `verification.status` is no longer `FAILED` and
   `verification.mismatch` is `null`, the receipt passes its contract, and
   `listVerificationMismatches` still lists the row with the current status. A third run that
   fails again: the field is back (same `recorded_at` as the row), still one row and one event.

## 7. Delivery, in order

1. Migration (table, guard, the function `recordVerification` calls) + db tests: one `core` PR.
2. Worker and receipt builder + the read function: one `core` PR, after C3's contract field.
3. Chat and e-mail delivery: inside the core of feature 2.

## 8. Open points

1. **Founder:** also alert the opposite case (reported `failed`, but the source shows it happened)?
   Proposed: after the debut.
2. **Founder:** should N mismatches of one key within a window turn its kill switch on (a fourth
   anomaly rule)? Proposed: after the debut; version 1 only alerts.
3. **C3:** the event type name and the receipt field name are proposals; say if the contract wants
   others before PR 1.
