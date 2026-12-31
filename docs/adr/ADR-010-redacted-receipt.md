# ADR-010 — The receipt of an action whose content was erased

- Status: **Proposed** (draft by C2 at the founder's request of 5/12/2026, #278 7446024805; C1 to
  agree by comment before any code, C4 to review as a `core` PR; the founder's D1 and D4 of
  `docs/lev-010/spec-erasure.md` §9 are the mandate)
- Date: 2026-12-05
- Ticket: LEV-010 (erasure on request)
- Amends: hard rule 3 (events are append-only: one controlled exception, §2.3), ADR-001 §3
  (what a snapshot and an approval mean), `docs/api-spec-v1.md` receipt (one additive field,
  §2.5; the public shape belongs to C3)
- Read with: `docs/lev-010/spec-erasure.md` (what is erased and how), ADR-005 §2.4 and §2.8
  (account lock, tombstoned person), ADR-008 (kill switch), ADR-001a (evidence)

## 1. Context

A customer may ask us to erase their data (GDPR Art. 17). The founder decided (D1) that the beta
**redacts** the free-text content of the append-only action tables and keeps the ids, the
hashes, the states and the cost amounts, instead of encrypting content per org. The tables are
append-only on purpose (hard rule 3): the receipt is the audit trail.

Redaction leaves the receipt of an erased action in a state no rule describes today:

- `action_snapshots.hash` and `approvals.snapshot_hash` are stored columns and stay, but the
  `content` they were computed from is gone. Hard rule 4 ("an approval is bound to a snapshot
  hash") is still true as equality of two stored hashes, but nobody can recompute the hash.
- `verification_results.evidence` is gone. Hard rule 6 says VERIFIED needs stored evidence.
- A receipt that shows `{"erased":true}` as if it were the content cannot be told apart from a
  customer who proposed exactly that JSON.

This ADR says what the receipt, the verifier and the worker mean in that state, so the function
`erase_account` (C1) and the receipt builder agree, and so a reader of an erased receipt is never
told something false.

## 2. Decision

### 2.1 Content is replaced; the marker is a row, not a value

- The content columns listed in spec-erasure §3 are replaced by a fixed tombstone: JSON columns
  by `{"erased":true}`, text columns by the text `erased`. The tombstone is **not** a marker. A
  customer can propose that exact JSON, so no reader or verifier may conclude "erased" from the
  value.
- Four columns cannot take that tombstone because of a constraint they already have, and take one
  of the same kind, fixed by the row's own id and by nothing of the customer's (migration 0067):
  `action_agents.name` (unique per org) becomes `erased:<row id>`; `cms_sites.base_url` (unique per
  org, must be https) becomes `https://erased.invalid/<row id>`; `users.display_name` becomes
  `Erased account` (spec-erasure §3); `outbox_events.event` keeps its `id` and `type` and becomes
  `{"erased":true,"id":…,"type":…}` (the same shape the write guard of §2.8 stores, migration 0066). §2.11 adds a fifth kind, `key`.
- The marker is a row in a new table `org_content_erasures` (`org_id` primary key, `erased_at`,
  `erasure_request_id`): **one row per erased org**, insert-only (append-only trigger like the other
  ledgers, no guarded bypass), RLS (a tenant may **read** its own row; no role but `erase_account`
  may insert), two-tenant test. Erasure is per account, so every action of the org is erased at once
  and one row says so; it also gives the write guard of §2.8 a single index lookup on a column every
  content table has (`org_id`), which a per-action marker would not (kill-switch notes, alerts and
  policies have no `action_id`). `erase_account` inserts the row in the same transaction as the
  redaction, for the account org and for each child client org; a second run inserts nothing (primary
  key, idempotent). A table of its own, and not a column on `actions`, because `actions` is guarded too
  (`guard_actions`, migration 0013: only the status columns change, only through `action_events`), and
  the marker must not weaken that guard.
- `erasure_requests` (spec-erasure §5) stays the operator's record of who erased what and when and
  is not readable by a tenant; `org_content_erasures` is what the receipt reads.

### 2.2 What stays true after erasure

| Thing                                              | After erasure                                                                                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions.id`, `type`, `seq` of events, statuses    | Unchanged. The receipt still shows that the action existed, who (an opaque id) approved, that it ran and what state it ended in.                                                                                                            |
| `action_snapshots.hash`, `approvals.snapshot_hash` | Unchanged and still equal. **Meaning changes:** the hash is the hash of the content that was approved, **kept as a record, no longer recomputable**. It proves nothing about the current (erased) content.                                  |
| Cost amounts and ids                               | Unchanged (not personal data; keep the ledger consistent, hard rule 7).                                                                                                                                                                     |
| Event `reason` and `data`                          | Tombstoned. The event sequence, the axis, from/to status, actor kind and id and time stay.                                                                                                                                                  |
| Verification `check` and `result`                  | Unchanged: VERIFIED stays VERIFIED. The `evidence` is tombstoned. **Documented exception to hard rule 6:** the evidence existed when the result was recorded; the receipt says it was erased afterwards (§2.5) and never invents a new one. |

Nothing that is erased is ever shown again as if it were current, and nothing is re-verified or
re-computed from erased content.

### 2.3 The exception to append-only is narrow

(Spec-erasure §4 has the mechanism; this is the meaning.) The only change the append-only
triggers allow is "this named column of this row of the org being erased now equals its
tombstone" inside `erase_account`'s transaction. Every other UPDATE or DELETE is still refused
for every role. The named columns are the rows of one catalog table, `erasure_columns` (migration
0067, append-only, no grant): the append-only guard and the function that replaces the content
both read it, so they cannot disagree. A later migration that adds a content column adds its row
there (the completeness test of spec-erasure §8 item 6 fails otherwise). Hard rule 3 is amended
only by this sentence and the section above; it is not weakened for any other purpose.

### 2.4 What the system does with an erased action

1. **An erased action never executes.** `erase_account` first takes the account lock (ADR-005
   §2.4), which is a kill-switch row (ADR-008): propose, token issue and dispatch are refused
   while it stands, and it stays. **The account lock alone is not the guard for content written
   after the check**: on `main` only propose reads the switches, while a result report, an observe or
   outcome write and a verification insert do not (C4, #808 7453447143); that gap is closed by the
   write guard of §2.8. As a second, independent guard, **every path that reads snapshot content
   to act** treats the org's row in `org_content_erasures` as "stop: no call to the outside, no new
   verification result, record `INVALIDATED` with reason `content_erased` where the state machine
   allows it". C1's grep of `actionSnapshots` on `main` (b5a043ac, #278 7446477212) found these
   readers, and this ADR lists them so the implementing PR covers each one:
   `packages/db/src/actions/dispatch.ts` (recomputes the hash; a tombstone already fails there as
   `content_changed`, the explicit check gives the clear reason), `apps/worker/src/run.ts`
   (managed execution reads the content to call out), `apps/worker/src/observe.ts` and
   `packages/db/src/jobs/outcome.ts` (reconciliation of an `UNKNOWN` action compares title and
   content with the outside), and `apps/worker/src/verify/run.ts` (verification reads the
   parameters: a URL and, for connectors, the order or page id). `execution-token.ts` does not read
   content and the account lock stops it. A later reader of snapshot content is a bug unless it
   checks the marker; the implementing PR adds the question to `docs/review-checklist.md` (C4's
   file) as a proposal.
2. **In-flight work is not guessed.** `erase_account` **refuses the request**
   (`refused_active_actions`, nothing changed, logged like the legal-hold refusal) when the org still
   has **any unfinished job of any kind**, or an action whose execution is `IN_PROGRESS` or
   `UNKNOWN`. One rule, no list of job types, so a job type added later cannot slip through (a
   result that was reported while its **verify job is still queued** is the case that a list of
   dispatch and reconcile jobs would miss: the worker would verify against a tombstone and could
   record a wrong `FAILED`). The operator waits for the queue to drain or for reconciliation, or
   closes the action by hand. This keeps hard rule 5 (never resend, outcome unknown) intact:
   erasure never turns an unknown outcome into a lost one, and overwriting an `UNKNOWN` action would
   remove the read-only reconciliation that rule 5 relies on. `AUTHORIZED` and `PENDING` actions
   that have not started are left as they are; they cannot run (point 1).
   **Verify-only reads count** (F16-1, 28/12): a queued or claimed read of a verification refuses the
   erasure too; an open signing job does not (ADR-018a). **One moment stays open** (F16-10): an
   e-mail, chat message or webhook that the worker has already taken to send at the moment of the
   erasure still goes out, to the address it had. The database records an attempt before the call
   and its outcome after it, so it cannot tell "leaving now" from "outcome unknown"; the send itself
   ends within its own deadline of seconds.
3. **A reviewer cannot approve erased content.** An action that is `PENDING` and erased is
   shown by the web with the existing "no content to review" message (`snapshot.content` is
   `null`) and no decision is offered.
4. **Approval stays valid as a record.** The approval row is not touched; hard rule 4 is about
   what may run, and nothing erased may run.

### 2.5 The receipt

The receipt keeps its schema `levyrail.receipt.v1`. One **additive** field and two defined
values:

- `snapshot.erased_at`: `string | null` (RFC 3339, from `org_content_erasures.erased_at` (of the action's org); `null` when
  not erased). Added to the Zod contract and the OpenAPI by C3, the receipt builder by C1.
- `snapshot.content` is `null` when erased (it is already allowed to be `null` and the web already
  handles it). The receipt never returns the tombstone.
- `snapshot.hash` is returned as stored. A consumer must not recompute it when `erased_at` is
  not null; the API spec says so.
- `events[].reason` and `events[].data` are `null` for every event recorded **before** the erasure.
  An event recorded **after** it (for example the system's own `INVALIDATED` with reason
  `content_erased`, §2.4) carries that system reason, which holds no customer content, and is shown.
- Each verification item keeps `check`, `result`, `result_id`, `checked_at` and has
  `evidence: null` (the receipt contract of `connector_read` from #800 is a closed key today, so C3
  allows `null` there in the same contract PR; the builder is `apps/api/src/receipt-json.ts` and
  `packages/db/src/actions/receipt.ts`, C1, which reads the marker row with the snapshot) with the receipt-level `snapshot.erased_at` as the reason; the builder does
  not build a typed evidence object from a tombstone.
- **As built (slice L4b; what the builder can still know).** The data of an event is erased with
  its reason, and three things the builder read from it go with it: (1) which result rows the
  latest verification event cited: the builder shows the rows of the **latest run** instead (one
  run records its rows in one transaction, so they share `recorded_at`; the rows of the action with
  the greatest `recorded_at`), which is the same set, since a run cites exactly the rows it wrote;
  (2) the `outcome` of the dispatch attempt: read from the kept transition instead (the dispatch's
  own event that left `DISPATCHING` ends in `SUCCEEDED`, `FAILED` or `UNKNOWN`; a managed action
  has one attempt at most), which is what the receipt contract replays too; (3) the reason `policy_unreadable` of a DENY: not shown. "Recorded before the erasure" is
  `action_events.recorded_at <= erased_at`, both on the database clock, never the worker's
  `occurred_at`. An event after it shows its reason unless the value is the text tombstone (the
  write guard of §2.8 stores it for anything but the system's own word): hidden, and that is the one
  place a value is compared, in the direction of showing less. The approver's `display_name` is
  `null` (its stored value is the tombstone `Erased account`).
- The receipt text shown to people (web, quickstart output) says: "The content of this action was
  erased at <time> at the customer's request. The record of what happened is kept."
- The SDKs and the MCP server already treat `snapshot.content` as nullable; an older client is covered by
  api-spec §1.9 (responses may gain fields; clients ignore unknown ones).

### 2.6 Alternatives not chosen

- **Per-org encryption** of every content column (crypto-shredding): the founder's D1 deferred it;
  it changes the snapshot, propose and receipt contracts and does not fit before 29 Jan.
- **Hard delete** of the action rows: breaks the ledger, the event sequence and `approvals`
  references, and a receipt would 404 for a payment that was approved and ran.
- **The tombstone value as the marker:** forgeable by the customer (§2.1).
- **A per-event or per-evidence `erased` flag:** more columns on append-only tables for no extra
  meaning; one marker row per org is enough because erasure is per account.

### 2.7 The connector tables (migration 0059, #805)

These tables came after spec-erasure §3 and are classified here (C1, #278 7446477212):

- `connector_secrets` (the customer's own API key, encrypted): the row is **deleted outright**. The
  table is not an append-only ledger and `revoke_connector_account` already deletes it that way.
- `connector_accounts`: `label` (text the customer typed) and `host` (a shop name) become the
  tombstone; the status becomes revoked.
- `connector_evidence_keys.object_id` (the provider's id of a refund or an order, which can be tied
  to a person): **kept** by default, because it is only the key that stops one object from being used
  twice and removing it needs a second append-only exception. Open point 2.
- The anomaly alert table (0058) holds no free text from the customer and is kept.

### 2.8 Writers that commit while the erasure runs

C4 found (#808 7453447143) that a write which commits **after** `erase_account` has checked for
unfinished work, but is invisible to its `UPDATE` statements (READ COMMITTED), would keep its content
for good: an agent's result report for a token issued just before, the verification job that report
queues, an observe or outcome write. The check for unfinished work narrows this and does not close it.
The rule:

1. **Serialise through the lock pattern of ADR-008, not an advisory lock.** An advisory lock can be
   taken by any database role with any key, so a tenant session could stall every writer (the lesson
   written into ADR-008 §2.5). The org gets an **erasure gate and an erasure hold** in a lock table
   that no runtime role can reach. `erase_account` takes the gate exclusively and keeps it to commit,
   **before** its check for unfinished work, then waits only for inserts already under way; every
   writer of a content column (§3 of the spec) passes the gate, takes the hold shared and **then**
   decides. So when `erase_account` goes on to its `UPDATE`s, every write that took the hold has
   committed and is seen by them, and every later write sees the marker. Lock order is fixed
   (amended 7/12 after C1's check against `lock_account()` and the dispatch path; agreed by C2 and
   C4 on issue #278): **erasure rows first, kill-switch rows after**, for writers and for
   `erase_account` alike. Dispatch inserts an action event (content: an erasure pass) before its
   guarded attempt insert (a kill-switch pass), so the opposite order would deadlock with it.
   Therefore `erase_account` does **not** lock the account itself. The operator script calls
   `lock_account()` first, in its own committed transaction; `erase_account` takes the erasure lock
   of each org, then the kill-switch hold row `FOR SHARE` (the order of a writer; `unlock_account`
   takes that row `FOR UPDATE` and so waits for the erasure to commit), and only then, in a later
   statement, reads whether the account is locked. Not locked → it refuses `account_not_locked` and
   changes nothing. `erase_account` makes no guarded insert (`kill_switch_pass`): the guard would
   refuse it on a locked account, and a second pass in one transaction is forbidden (migration
   0039); what it records, it records in tables without that guard. The lock rows of an org exist
   from the org's creation (migration 0064), and a transaction that writes many content rows goes
   to the gate once per org and re-takes only the hold for the rest.
2. **The check is a trigger on the content tables, not a call in each writer**, so a writer added
   later cannot forget it. A `BEFORE INSERT` trigger on each table of the content class (and of
   spec-erasure §3's mutable class) does step 1 and then looks up the org's row in
   `org_content_erasures`. If the row exists: for a table that records what happened (events,
   results, reports, observations, alerts) the trigger replaces the content columns of the new row
   by the tombstone, so the ledger still shows that the step happened and holds nothing of the
   customer's; for a table where a new row has no meaning after erasure (a snapshot, a draft, a
   policy version) it **refuses** (`content_erased`). Propose is already refused by the account lock.
3. **A test, red first:** one connection reports a result (or inserts a verification result) for an
   org while another runs `erase_account` for it, interleaved so that the write commits after the
   check and before the `UPDATE`s, and again after them: in both orders the row is either refused or
   stored with the tombstone, **never with plaintext**, and a text dump of the org finds none (real
   PostgreSQL, two tenants; tenant B's concurrent writes are unaffected).
4. **An erasure asked for again cleans what came after the first** (accepted by the maintainer,
   31/12/2026). It runs the same pass once more, over the orgs that the person's erasure marked and no
   other. With nothing to clean, the answer and the database are as before. Otherwise the first counts
   come back with one line `again:<class>` for each class that had rows, and a row of its own in
   `erasure_requests` says who asked and what went. The markers and the time of the first erasure do
   not change. A legal hold that came since is refused, as at a first run.

### 2.9 The wallet tables (migration 0060, ADR-009 §5)

A wallet address is pseudonymous data of the customer; a recipient address is a third party's.
Classified here by C1 with the migration, as ADR-009 §5 asks:

- `wallet_limits`: the row is never deleted (ADR-009 §2.4). At erasure every limit becomes zero and
  `allowed_recipients` becomes the empty list, so the wallet is closed and its list of recipients is
  gone. The key (`network`, `asset`, `wallet`) is **kept**: it is what the ledger rows refer to.
- `wallet_limit_events.before` / `.after` (limits and recipient lists as a person set them): become
  the tombstone, under the same narrow exception as the other append-only content columns (§2.3).
- `wallet_spend` and `wallet_spend_events` (wallet, `pay_to`, amounts, day, state): **kept** by
  default. They are the ledger a receipt's `x402` block reads, they hold addresses and integers and
  no free text, and the snapshot payload that also names them is already replaced (§2.1). Open
  point 4.

### 2.10 The VAT tables (migration 0063, ADR-012 §2.6)

- `vat_info_blocks.block` repeats facts of the snapshot (the countries, the amount) and the VIES
  result: it is snapshot-derived and becomes the tombstone with the snapshot, under the same narrow
  exception as the other append-only content columns (§2.3). `version`, `as_of` and
  `rates_snapshot_id` are kept.
- `vat_checks` holds a result, two times and a consultation number, no VAT number and nothing VIES
  says about the trader: **kept**.

### 2.11 Strings the caller chose (R6PD-2, amended 28/12/2026)

The Idempotency-Key (printable ASCII, up to 255 characters), the object id of a verification (up to 512) and the reporter's `external_action_id` are chosen by the customer's agent. They can hold a
name, an order number or an address. §2.1 replaces the customer's own content, but these columns
were not on the list, so they stayed in clear. This section adds them.

1. **Kinds.** Five of the six columns of point 3 take the existing kind `id`: `erased:<row id>`.
   The sixth, `actions.idempotency_key`, takes a new kind `key`, because its CHECK
   `actions_idempotency_key_namespace` requires `user:<user id>:` in front of a person's key. The
   tombstone `key` keeps that prefix (the literal `user:`, a lower-case UUID in the 8-4-4-4-12 form,
   and `:`: 42 characters) when the old value has it, and the prefix of a person's action is always
   the real proposer: `user:<user id>:erased:<row id>`. No other column keeps any part of the
   caller's string: an agent may store `user:<any uuid>:…` in the others, so a kept prefix there
   could be the customer's own text. The tombstone is computed from the old value and the row id
   only, as `erasure_tombstone()` already is, is printable ASCII, and fits every length and charset
   CHECK. `erasure_columns_kind_known` allows the new kind.
2. **A tombstone cannot collide with a stored key, and a stored key cannot stop the erasure.** Only
   `actions`, `workflows` and `verifications` have a unique key on `idempotency_key`, and it is not
   deferrable. A caller may store `erased:<id of an older row>` (a string is a string); two
   conditions make that harmless:
   - A row's id and `created_at` are made by the server inside the request that stores the row,
     never taken from a body, and the key never changes afterwards. A caller learns an id only after
     that row has committed, so a key can only name an **older** row, never a newer one, and no
     cycle can exist (C14's reading of the insert paths; if the migration's author finds a path where
     a caller supplies a row's id, this point is reopened and a refusal at insert returns).
   - `erasure_redact()` therefore redacts the rows of these three tables **newest first**
     (in the order `created_at DESC, id DESC`, as a loop: an `UPDATE` has no row order of its own), before the others, so each row frees the name that an
     older row needs. A single UPDATE of the whole set would fail on a chain.

   The migration **reports** how many stored keys start with `erased:` and never stops on the
   number: a caller's string must not be able to stop a release. There is no refusal at insert and
   no contract change. If a duplicate appeared all the same, the erasure would fail as a whole, with
   nothing half done. A temporary value (`erasing:<id>`) is not used: it would widen three guards by
   a second allowed change, and it is itself a string a caller can store.

3. **Group 1, decided here by the rule of §2.1:** `actions.idempotency_key`,
   `workflows.idempotency_key`, `execution_tokens.idempotency_key`,
   `execution_reports.idempotency_key`, `execution_reports.external_action_id` and
   `verifications.idempotency_key`. They become rows of `erasure_columns`: kind `key` for `actions`, `id` for the other five.
   - `workflows` and `execution_reports` are guarded by the append-only function and need nothing
     else for the change itself.
   - `guard_actions`, `guard_execution_tokens` and `verifications_guard` refuse any change outside
     their own columns, so each gets one more branch with the three conditions of §2.3: the setting
     `levyrail.erasure` is on, the row's org has its marker, and `erasure_change_ok()` is true.
     Without the setting, or for an org with no marker, each guard refuses exactly what it refused
     before.
   - **The write guard of §2.8 covers them too.** A row stored while the erasure runs, or after it,
     must not keep its key. `execution_reports` and `verifications` already have the tombstone
     trigger, but it stores the plain text `erased`, which collides on the unique key and breaks the
     CHECKs: it learns the kind `id` for these columns (`erased:<new row id>`). `workflows` and
     `execution_tokens` take a `zz_erasure_guard` trigger in refuse mode (a new workflow or token of
     an erased org has no meaning, as for a snapshot). `actions` takes none: the snapshot insert of
     a new action is refused already. The interleaving test of §3 covers all six.
   - `idempotency_keys` (the replay table) also holds the key; its rows are deleted by the erasure and
     by their expiry, so it needs nothing.
   - **A result report replayed after the erasure** is refused with `result_already_reported`: it
     sends nothing and stores nothing. The stored key of the first report is a tombstone, and the
     org's keys are revoked in the same transaction, so the replay can neither match the key nor
     start a new report. The test asserts that one report is stored, unchanged.
   - **Orgs already erased:** `erase_account` returns early for them, so the migration ends with one
     pass of `erasure_redact(<org>)` for every row of `org_content_erasures`. That function reads the
     catalog and changes nothing when it is run again.
   - **A receipt** that carries one of these values (the reporter's `external_action_id`) returns
     `null` for an erased org, not the tombstone (§2.5); the reader change is C1's.
4. **Group 2, not decided here (the maintainer's, §4 point 2):** provider object ids that the
   customer's agent can also write: `verifications.object_id`, `verifications.object_key`,
   `connector_evidence_keys.object_id`, `x402_reports.transaction` (the same string as the
   reporter's `external_action_id` for x402; the table has no `id` column, its key is `report_id`, so
   `erasure_redact()` would pass NULL and kind `id` would give NULL: the function takes the id from
   `report_id` for that table; until then this copy stays in clear), and the provider's request or
   reference ids in the usage and cost tables (`provider_request_id`, `source_ref`: C1 classifies
   each, "erase" or "kept: the provider's id, not the customer's", with the reason). They are kept
   until the maintainer answers. If the answer is "erase":
   - the kind is `id`, not a hash: a hash of a short id can be guessed (spec-erasure §3), so the
     words "replaced by their hash" in §4 point 2 do not apply to these columns;
   - `verifications_object_key_once()` gets the branch of point 3;
   - `connector_evidence_keys` has no `id` column and `object_id` is part of its primary key, so the
     rows of the erased orgs are deleted, not changed. `reject_append_only_change()` refuses every
     DELETE, so this is a second narrow exception to §2.3, for that one table, under the same
     setting and marker; the table takes no new row for an erased org (a refuse-mode trigger);
   - signing (0163) hashes `object_key` and `object_id`. An unfinished signing job does not hold the
     erasure back, so C1 either makes the signer skip an erased org or states that the signed value
     is the tombstone and the receipt says so.

   If the answer is "keep", the data map says so, as today. Group 2 may be a second migration of the
   same shape; group 1 does not wait for it.

5. **Unchanged:** stored hashes (§2.2). `object_id` is also returned by the verification routes
   (`verifications.ts:87`, `verification-json.ts:20`); under "erase" they return the tombstone as a
   plain string, which the contract allows.
6. **Tests (red first):** two orgs and two sites; every column of group 1, in each kind of row (an
   agent's key, a person's key); the other org byte-identical; a second run changes nothing; each
   guard still refuses the same UPDATE without the setting and for an org with no marker; a
   person's `actions` tombstone keeps the `user:<user id>:` prefix; an agent's verification with the
   key `user:<uuid>:name` ends as `erased:<row id>`; a chain `name-1`, `erased:A`, `erased:B` (at least three rows, red with a single `UPDATE`) in
   `actions` and in `verifications` is redacted without a duplicate; the count of stored `erased:`
   keys is reported and stops nothing; a row inserted while the erasure runs and one inserted after
   it keep no key; an org erased before the migration is redacted by it.

## 3. Consequences

- One migration (C1): `org_content_erasures` (§2.1), the write guard of §2.8 and the guards of
  spec-erasure §4. With it, `erase_account` inserts the marker row(s), and gains the `refused_active_actions`
  refusal. Code (C1): the receipt builder and the `content_erased` refusal in the paths of §2.4.
  Contract (C3): `snapshot.erased_at`. Web (C2): the sentence of §2.5. Operator script and
  runbook (C2): `infra/ops/erase-account.sh`, after this ADR is accepted and the staging check.
- A later migration (C1): the columns and guard branches of §2.11, after this section is agreed.
- A restore from backup brings erased content back; the runbook re-applies `erasure_requests`
  made after the backup before the service opens (spec-erasure §7), and the same step re-inserts the marker row(s).
- The tests (red first, spec-erasure §8 plus, and the interleaving test of §2.8): the receipt of an erased action has `content`
  null, `erased_at` set, the stored hashes equal, VERIFIED unchanged and evidence null; a
  customer that proposed the tombstone JSON is **not** shown as erased; an erased action cannot
  be dispatched, issued a token, or approved; erasure is refused while an action is `UNKNOWN`;
  tenant B's receipts are unchanged byte for byte (two tenants, two sites).
- Not legal advice. The wording to the customer and the public text are the founder's.

## 4. Open points (for C4 and the founder)

C1 read this ADR at `10f37de8` and agrees with §2 with the three corrections now in §2.4 and §2.7
(#278 7446477212); the first and third of the original points are therefore settled:

1. **Readers of snapshot content: settled** (§2.4 point 1, the list is C1's grep on `main`).
2. **Provider object ids in connector evidence** (`object_id`, §2.7): kept by default; the founder
   decides whether to redact them, in which case they are replaced by their hash and the
   completeness test of spec-erasure §8 item 6 changes with it. All other evidence is redacted by
   one rule, so the function never reads content to decide.
   (Amended 28/12/2026: §2.11 point 4 lists the columns of this kind and what "erase" means for
   each; it replaces the words "replaced by their hash".)
3. **`refused_active_actions`: settled** as "any unfinished job, or an action `IN_PROGRESS` or
   `UNKNOWN`" (§2.4 point 2). If the founder prefers erasure to proceed over an `UNKNOWN` action,
   hard rule 5 must be restated instead; this ADR recommends the refusal.
4. **Addresses in the wallet ledger** (`wallet`, `pay_to` in `wallet_spend`, the key of
   `wallet_limits`; §2.9): kept by default, as the provider object ids of point 2. An address on a
   public chain can be tied to a person, so the founder decides whether erasure replaces them by
   their hash; the ledger's totals do not need the address itself.
