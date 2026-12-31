# LEV-010 spec: erasing a customer's data on request

Status: founder decisions D1, D2 and D4 recorded (§9, 5 Dec 2026). Before any code: the ADR of the
redacted receipt (C1 writes, C4 reviews; founder, D4) and the staging check of 7 Dec (founder); and
the same ADR must confirm C1's answer to D3 (§9). Nothing is built until then (hard rule 8).
Owner: C2. Needs from C1: the database function of §5 and its migration. Not legal advice; the
legal text is the founder's (see `docs/lev-010/*-draft.md`).

## 1. What this is

BETA_SCOPE (LEV-010) promises an operator script that deletes **one customer's** data when the
customer asks by e-mail, before the debut (~29 Jan). The script must:

1. delete that customer's data and nobody else's (two-tenant test);
2. leave no personal data behind, in the live database;
3. keep the append-only ledgers consistent (crypto-shredding or an equivalent where needed);
4. log who ran it and when.

It is an **operator** script run by the founder (or an operator he names) on his own machine, with
the same shape as `infra/ops/account-lock.sh` (ADR-005 §2.4): a shell wrapper over one
`SECURITY DEFINER` database function, a `--dry-run` default, no secret on the command line.
No public route, no self-service button in the beta.

## 2. Who asks, and what "one customer" means

- The request arrives by e-mail. It is accepted only from the registered address of a **person**
  (`people.email`). A request from any other address gets a confirmation link sent to the registered
  address and is handled only after that (founder, D2, §6). No identity document or photo is asked
  for. The check is the operator's, written in the runbook, not in code.
- In the beta a person has exactly one `users` row in exactly one client org, under one account
  org (ADR-005 §2.2). The unit of erasure is therefore the **account**: the person, the account org,
  its child client org(s) and everything with their `org_id`.
- A person who asks to delete only some data (for example one action) is not served by this script;
  the operator answers by hand and opens an issue. The account lock is owner-only in the migration (0042) while ADR-005 §2.4 says "operator
  role"; this spec follows the migration. Rights to **access**, **rectification** and
  **export** are out of scope here (the customer reads and exports through the API and the receipt).

Roles (docs/lev-010/roles.md): for the customer's own content (action proposals, approval reasons,
notes) Levyrail is the **processor** and erases on the customer's instruction; for the account
(e-mail, sign-in times) Levyrail is the **controller**. One script, one request, covers both.

## 3. Data classes and what erasure does to each

| Class                                      | Tables (columns)                                                                                                                                                                                                                                                                                                                                     | Erasure                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity                                   | `people.email`, `users.display_name`, `organizations.name` (account org: "`<local part>`'s account")                                                                                                                                                                                                                                                 | **Overwritten** with tombstones (`people` and `organizations` are mutable; `users` is append-only like the rest of 0013, so `users.display_name` goes through the guarded bypass of §4): `people.email` = `erased+<person id>@erased.invalid`, `deleted_at` = now; names = `Erased account`. Mutable rows, so a plain UPDATE inside the function. |
| Sign-in material                           | `magic_link_tokens` (email, hashes), `sessions` (hashes, IP HMAC), `user_identities` (provider subject), `oauth_flows` (hashes, shop host; ADR-011 §2.9)                                                                                                                                                                                             | **Deleted** (rows for this e-mail and person; flows of the orgs; one-time tokens that carry one of the person's identities).                                                                                                                                                                                                                      |
| Credentials                                | `api_keys` (prefix, hash), agent keys                                                                                                                                                                                                                                                                                                                | **Revoked** through the existing revoke path (appends `api_key_events`); the hash stays because it identifies no one once the person is tombstoned.                                                                                                                                                                                               |
| Account state                              | the account lock (`lock_account()`, migration 0042; a kill-switch row, ADR-005 §2.4)                                                                                                                                                                                                                                                                 | The account is **locked** first (no new session, key or action while erasing) and **stays locked**.                                                                                                                                                                                                                                               |
| Tenant content in append-only tables       | `action_snapshots.content`, `action_events.reason/data`, `cost_events.reason/data`, `verification_results.evidence`, `execution_reports.usage_result`, `action_observations.evidence`, `cost_alerts.data`, kill-switch `reason`, resolution notes, and the append-only `users`, `policies.document`, `action_agents.name`, `cms_sites`, `cms_drafts` | **Redacted** by the function of §5 (see §4): the content is replaced by a fixed tombstone, the **hash column and the ids stay**.                                                                                                                                                                                                                  |
| Mutable tenant content                     | `idempotency_keys.response_body`, `outbox_events.event`, `outbox_deliveries.error`, `webhook_endpoints.url` (not append-only: check each trigger)                                                                                                                                                                                                    | **Deleted or tombstoned** the same way (not append-only, so a normal UPDATE/DELETE inside the function).                                                                                                                                                                                                                                          |
| Vault and legacy tax archive               | `pii_subject_keys`/`pii_values` (migration 0010), and the LEV-005a archive tables `parties.display_name`, `raw_events.payload`, `tax_id_checks`, `evidence`, `transactions`                                                                                                                                                                          | Vault: call `shred_pii_subject()` for each subject of the org. Archive tables: classified in `docs/privacy/data-map.md`; each is either redacted through the guarded bypass or listed there as kept with its legal basis.                                                                                                                         |
| Counters and technical rows with no person | `rate_limit_buckets` (HMAC), `org_daily_usage`, `budgets`, `cost_*` amounts                                                                                                                                                                                                                                                                          | **Kept** (amounts and ids only; the HMAC key is secret, and buckets expire in 1 day). Budget and cost **amounts** are not personal data and keep the ledger consistent.                                                                                                                                                                           |
| Auth log                                   | `auth_events` (kind, user id, key id, time)                                                                                                                                                                                                                                                                                                          | **Kept**: opaque ids only (ADR-005 §2.8); the user id points at a tombstoned row.                                                                                                                                                                                                                                                                 |
| Erasure record                             | new `erasure_requests` (§5)                                                                                                                                                                                                                                                                                                                          | **Kept** (accountability, GDPR Art. 5(2)): request id, person id (not the e-mail), org ids, who ran it, when, reason, per-class counts, the SHA-256 of the e-mail address as received (for matching).                                                                                                                                             |
| Backups and logs                           | managed backups (LEV-009), application logs                                                                                                                                                                                                                                                                                                          | Not touched by the script. Rule in §7.                                                                                                                                                                                                                                                                                                            |

Strings that the customer's agent chose (the Idempotency-Key, the reporter's `external_action_id`, and
(if the maintainer agrees) provider object ids) are classified in ADR-010 §2.11, which adds a tombstone
kind `key` and the guard branches it needs.

Third parties: content may name other people (the customer's own users, a counterparty in an
`http.request` body). Connector actions (debut feature 1) add more: the Gmail action's `to`
puts the **recipient's e-mail address** in the snapshot and so in the ledger, and the `payload`
fields of the other connector actions can hold free text such as Gmail's `subject` or Slack's
`summary` (a message body is never in a payload; the agent sends its SHA-256, F1 spec). These live in `action_snapshots.content` and the other columns of the "Tenant
content" row above, so redaction of the whole org content (§4) removes them with the rest. A connector
column that holds content and is not in that list is added to it by the PR that creates it. The **connector evidence**
(`verification_results.evidence`, `action_observations.evidence`) holds no text and no hash (C4's
check on #797). The text hash an agent supplies for a Slack action sits in the snapshot content
and is redacted with it: a hash of a short text can be guessed, so it is not kept because it "is
only a hash". The connector account itself (`connector_accounts`, #789: a `credential_ref`, no
secret) is not in the list of §3 yet; the PR that adds the table adds its row here (C1, #789). There is
no per-person search inside content, and the script never reads content to decide.

## 4. Why redaction, not encryption, in the beta

The decision of 18/11/2026 (`docs/decisions/2026-11-18-du-lieu-ca-nhan.md`) makes new personal data
live in the encrypted store `pii_values` and be erased by destroying the data key. That store exists
(migration 0010, `shred_pii_subject()`), but nothing in the **action** tables uses it: snapshots,
events and notes hold customer content directly, because the customer decides what goes in an
action (ADR-001/ADR-007). Moving every free-text column into per-org encrypted values is a change of
the proposal, snapshot and receipt contracts and is **not** a beta task.

What the beta keeps consistent is the part a verifier or auditor actually relies on:

- `action_snapshots.hash` and `approvals.snapshot_hash` are **stored columns**. Redacting `content`
  does not change them, and the approval row still names the hash that was approved (hard rule 4).
  After redaction the hash can no longer be recomputed from content; the receipt must say so.
- The state of an action (`actions.status`, the event sequence `seq`, from/to status, actor kind
  and id, times, cost amounts) is **not** content and stays: the receipt can still show that an
  action existed, was approved by an opaque approver, ran, was verified and cost X.
- Events keep their shape; only the free-text `reason` and the `data` object are replaced by
  `{"erased":true}` / the text `erased`.

The function must therefore: bypass the append-only trigger **only** for these named columns, only
for rows of the org being erased, only inside its own transaction (a transaction-local setting that a replacement guard function checks, as `guard_pii_subject_keys()`
does in migration 0010; any role can `SET LOCAL` the setting, so the safety is **no UPDATE grant for
runtime roles plus the setting check plus owner-only EXECUTE**, not secrecy of the setting), and write
one `erasure_requests` row in the same transaction (hard rule 3). Everything else stays
append-only. As built (migration 0067, slice L3a): the exception is made inside
`reject_append_only_change()` itself and not by a replacement trigger per table, because the deploy
check (`infra/checks/rls-smoke.ts`) recognises an append-only table by that function. The named
columns are the rows of the catalog table `erasure_columns`; the function lets an UPDATE through
only while the setting is on, **and** the row's org has its marker row, **and** every other column
is unchanged, **and** each named column is unchanged or (if it held a value) equals its tombstone.
For a table with no row in the catalog nothing changes.

**Alternative (not chosen: the founder decided redaction, D1 in §9)**: encrypt content per org from now on
(envelope key per org, destroyed on erasure). It gives real "unreadable but present" semantics and
no trigger bypass, but needs an ADR (it changes what a snapshot and a receipt carry), a migration for
every content column and a change in the propose, receipt and worker paths. It does not fit before
29 Jan with the debut work (T2 staging 7/12, e2e 18–21/12). The change needs an **ADR** (hard rule 8: a receipt of an
erased action means something new, "content erased", and a hash that can no longer be recomputed);
ADR-005 §2.8 only covers tombstoning the person. The ADR is written by C1 and reviewed by C4 (D4, §9) before any
code.

## 5. The database function (C1)

`erase_account(p_person_id uuid, p_requested_by text, p_reason text, p_dry_run boolean default true)
RETURNS TABLE (class text, rows bigint)`. `SECURITY DEFINER`, `SET search_path = pg_catalog, public`,
owner = the migration role, no `GRANT EXECUTE` to anyone: only the database owner runs it, as with
`lock_account()` (migration 0042) and `infra/ops/account-lock.sh` (no runtime role). `p_requested_by` and `p_reason` are free text of at most 200 characters, validated like the
lock reason (printable, no controls, no bidi, no tag characters).

Steps, in one transaction (`READ COMMITTED`, `lock_timeout 20s`), all or nothing:

0. Legal holds: if an active `legal_holds` row covers the person or the org, `shred_pii_subject()`
   refuses (migration 0010). `erase_account` then **refuses the whole request** (raises
   `refused_legal_hold`, logs the attempt in `pii_erasure_log`, changes nothing); the operator
   answers the customer with the Art. 17(3) reason.
1. Resolve the person; unknown person → raise `no_such_person` (the script prints a generic
   error, never the e-mail). Already erased (`deleted_at` not null) → clean what was written since
   (ADR-010 §2.8 point 4) and return the stored counts, with a line `again:<class>` for each class
   that had rows. With nothing to clean it writes no row.
2. `FOR UPDATE` the person row, the account org, and the child orgs (fixed order: people, then orgs
   by id) so no concurrent propose or session can start. The account must **already be locked**
   by a committed transaction (the script of §6 calls `lock_account()` first): the function takes
   the erasure lock of each org (`erasure_lock`, migration 0064), then the kill-switch hold row
   `FOR SHARE`, then reads the lock state; not locked → raise `account_not_locked`, nothing
   changed (ADR-010 §2.8 point 1 as amended 7/12: the function does not lock the account itself).
3. Dry run: count only and **roll back**. The counts go to the operator, nothing is written.
4. Real run: classes of §3 in this order: revoke keys and sessions → delete sign-in rows → redact
   append-only content (guarded bypass) → tombstone mutable content → tombstone identity → insert
   `erasure_requests` (one row per request, append-only, RLS: not readable by a tenant).
5. Return the counts per class.

New table `erasure_requests` (id, `person_id`, `org_ids uuid[]`, `email_sha256` of the normalised
address, `requested_by`, `reason`, `counts jsonb`, `dry_run=false` only, `created_at`). No tenant
role has any grant. Forward-only migration (C1's), with a `need-migration` issue holding the exact
columns once this spec is agreed.

**As built (migration 0068, slice L3b; where it differs from the steps above, this paragraph
wins):**

- Step 0 and every other refusal **raise and change nothing**: `no_such_person`,
  `account_not_locked`, `refused_shared_account` (another person has a user row in one of the
  orgs: the request of one person is not the erasure of two), `refused_legal_hold` (an active
  `legal_holds` row of any of the orgs), `refused_active_actions`. A row written before a raise is
  rolled back with it, so the function cannot log a refused attempt; the operator script (§6)
  records it.
- Step 2: the erasure lock of each org first (in id order), then the person and org rows
  `FOR NO KEY UPDATE` (not `FOR UPDATE`: a writer waiting at the erasure gate holds `FOR KEY SHARE`
  on its org row and the two would deadlock), then the kill-switch hold rows `FOR SHARE`, then the
  checks. The account is locked only if **every** org of it is.
- "Active" (ADR-010 §2.4 point 2) is: a job `queued` or `claimed`, or an action whose execution
  is `QUEUED`, `DISPATCHING` or `UNKNOWN` (the schema has no `IN_PROGRESS`). A `token_expiry` job
  stays queued until the token's expiry even after the agent has reported; the operator waits for
  the worker to run it.
- Steps 3 and 4: the function runs the erasure once inside a block that is rolled back, to count;
  a dry run returns those counts. A real run then runs it again and stores the counts in
  `erasure_requests`; the two passes must agree or the function fails. Order inside a pass: revoke
  keys, delete sessions and magic links → delete `idempotency_keys` and `connector_secrets`, close
  `wallet_limits` → insert `erasure_requests` and the markers → `erasure_redact` (§4) → close
  `webhook_endpoints` and `connector_accounts` (their own guards allow exactly that change under
  the same setting and marker) → shred the vault subjects → tombstone `people` and
  `organizations`.
- §3 "Mutable tenant content": `outbox_events` and `outbox_deliveries` are append-only and go
  through the catalog of §4; `idempotency_keys` rows are deleted.

**Fail closed:** any table with an `org_id` column that the function does not list is a bug. A test
(§8, item 6) walks `information_schema.columns` for `org_id` and fails when a new table is neither
in the function's class list nor in an explicit allow-list ("kept: no personal data"), so a later
migration cannot silently add a table the erasure forgets.

## 6. The operator script (C2)

`infra/ops/erase-account.sh`, modelled on `infra/ops/account-lock.sh` (URL parsing, no echo of a bad
URL, `psql --no-password`, `ON_ERROR_STOP`):

```
infra/ops/erase-account.sh --person <uuid>  --by "<operator>" --reason "<text>"            # dry run
infra/ops/erase-account.sh --person <uuid>  --by "<operator>" --reason "<text>" --execute  # real
```

- Input is the **person id**, never the e-mail on the command line (shell history). A helper
  `--find-email <address>` prints the matching person id and the org ids and nothing else.
- `MIGRATION_DATABASE_URL` (the owner's URL), the same operator URL and the same accepted form as `account-lock.sh`; a bad or missing URL exits
  2 without echoing it.
- `--execute` is required for any write; without it the script prints the per-class counts and
  "dry run: nothing changed". With it, the script prints the counts and the `erasure_requests` id.
- The runbook (`docs/runbook/`) gets the full procedure: verify the requester (below), take a
  **backup note** (§7), run the dry run, read the counts to the founder, run `--execute`, answer the
  customer within 30 days (GDPR Art. 12(3)), file the request id.
- **Who may ask (founder, D2):** a request is accepted only from the **registered e-mail address** of
  the account. A request from any other address gets a confirmation link sent to the registered address;
  it is processed only after confirmation through that link. **No identity document or photo is asked for.**
- **Answer deadline (founder, D2):** the commitment in the public text is "within 30 days". A shorter
  internal target is not written in any public text.

## 7. Backups, logs and restore

- Application logs hold no content and no e-mail (ADR-005 §2.8); the sink and retention are LEV-009.
- Managed-database backups cannot be edited. Target: a backup expires within **30 days**
  (founder, D2). The number written in the privacy text is the real retention of the database plan,
  confirmed in LEV-009 **before** it is written there; after any **restore**, the operator re-applies
  every `erasure_requests` row made after the backup's time **before** the service is opened again
  (the table survives in the restored database only if it was in the backup, so the runbook keeps a
  copy of `person_id` + date in the founder's request log outside the database).
- The privacy text must say backups expire within that window (founder text, not ours).

## 8. Tests (written before the code; red first)

All on PGlite or PG17 as `infra/test/*.pg.test.ts` already do, with **two orgs, two sites, two
persons**:

1. Dry run: counts equal the real run's counts; nothing changed (compare a full-table checksum
   before and after).
2. Execute on tenant A: A's e-mail, display name and org name appear **nowhere** in a text dump of
   every table (`pg_dump --data-only | grep`), keys and sessions are dead, the account is locked,
   an `erasure_requests` row exists, `auth_events` and the cost amounts are unchanged.
3. Tenant B is bit-for-bit unchanged (checksum per table filtered by `org_id`), and B can still
   propose, approve and read its receipt.
4. Ledger consistency: for A's actions `approvals.snapshot_hash` equals `action_snapshots.hash`,
   `seq` is gap-free, cost amounts are identical, the receipt reads and shows "content erased", and
   the event append-only trigger still blocks an UPDATE from any role after the function ran.
5. Idempotent: a second run returns the stored counts and writes no second row; a concurrent
   propose by A during the run is serialized (the org lock), not lost.
6. Completeness guard: every table with `org_id` is classified (§5, fail closed).
7. Script: bad URL exits 2 without echoing it; no `--execute` writes nothing; `--find-email` prints
   only ids; the password never appears in the process arguments.
8. Authorization: no runtime role (`levyrail_app`, `levyrail_auth`, the worker role) can execute
   `erase_account`; the guarded bypass setting has no effect outside the function.

## 9. Decisions

- **D1 (founder, #278 7434341810, 5 Dec 2026): decided.** Redaction with a documented exception
  (§4), not per-org encryption now. Hard rule 3 (events append-only) gets a controlled, documented
  exception through the guarded bypass; it needs the ADR below before any code.
- **D4 (founder, same comment): decided.** An **ADR for the meaning of a redacted receipt** comes
  before code. C1 writes it, C4 reviews it.
- **D2 (founder, #278 7437157286, 5 Dec 2026): decided.** Identity: only from the registered e-mail,
  otherwise a confirmation link to it, no document photo (§6). Deadline: "within 30 days" (GDPR
  Art. 12(3)), no shorter number in public text (§6). Backups: "expire within 30 days" as in §7, the
  real number following the database plan's retention, confirmed in LEV-009 before it is written into
  the privacy text.
- **D3 (C1): answered, to be confirmed in the ADR.** The question: whether any trigger or verifier
  recomputes `action_snapshots.hash` from content (then redaction breaks it and we need an
  `erased_at` column the verifier respects), and whether the function lives in `packages/db/**`
  (C1's area: yes) with C2 writing the script and the tests of items 6-8. C1 reports (#278 7440898871) that only `dispatch.ts` recomputes the hash from content, that redacted content
  makes it fail closed there, and that no trigger or verifier recomputes it. The ADR of the
  redacted receipt (C1, reviewed by C4) states this with its evidence; this spec does not rely on
  it before then.

Order (founder, #278 7438454828): the ADR of the redacted receipt is the last of C1's items, after
#793 and its worker tick, #789, the F3/F5 read shapes, ADR-009/LEV-020 and the VAT spec. The code of
`infra/ops/erase-account.sh` waits for that ADR and for the staging check of 7 Dec (founder,
#278 7437157286).

## 10. Out of scope

Export of a customer's data (access right), per-record deletion, deletion at Anthropic or at the
customer's WordPress site (the customer revokes there; docs/lev-010/data-inventory.md), billing
records (LEV-011, not built), the Terms and Privacy pages (founder's text, a separate web PR once
he sends it).
