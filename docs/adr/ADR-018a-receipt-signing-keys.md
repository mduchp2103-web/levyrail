# ADR-018a — Receipt signing keys: storage, rotation, revocation and who signs

- Status: **Proposed** (wave 2, signed receipts; the format is ADR-018, C3)
- Date: 2026-12-12
- Ticket: wave 2, signed receipts (#278 7635331774, 7635449626) · hard rules 2, 3, 6, 10 and 16
- Agreed before this ADR: interface #278 7636053647 (C1), C4's six points 7636314555 (accepted in
  7636935559), C2's part 7636848138, C3's format and split 7646900468
- Owner of the code that follows: migrations, database functions, their tests and the worker's
  signer are C1's; `render.yaml`, the ops script, the runbook and the
  `/.well-known/levyrail-receipt-keys.json` route are C2's; the spec, the contract, the
  canonicalizer's location and the verifier libraries are C3's (ADR-018)

## 1. Context

ADR-018 signs a fixed payload (`levyrail.signed_receipt.v1`) as a compact JWS with `alg: EdDSA`
(Ed25519) over its JCS bytes, and serves the public keys as a JWKS. It leaves open where the private
key lives, how a key is added, retired and revoked, what the `kid` is, who may sign, how a signature
is stored and when it is made. A signature is only worth something if the private key never leaves
the one process that signs, and if a signature can only be stored for the data the database holds.

The database cannot check an Ed25519 signature (pgcrypto has none) and must not hold a second JCS
canonicalizer that could drift from the TypeScript one (C4 point 1). The design below lets the
database check **what** was signed (the payload's content against its own rows) and the worker check
**that** it was signed correctly (its own signature against the published key).

## 2. Decision

### 2.1 Keys and the `kid`

- One algorithm: Ed25519 (`alg` `EdDSA`, `crv` `Ed25519`, RFC 8037). Another algorithm is a new ADR.
- `kid` = `lr-<yyyymm>-<h>`, where `<yyyymm>` is the month the key was generated (UTC) and `<h>` is
  the first 8 hex characters of `sha256` of the raw 32-byte public key. The database recomputes
  `<h>` from the stored public key and refuses a row where it does not match.
- Each key is bound to one issuer (`iss` of ADR-018, the API's public origin), stored with the key.
  A payload whose `iss` differs from its key's issuer is refused (§2.4). Staging and production
  therefore never share a key.
- The issuer is configuration, not a secret: `LEVYRAIL_RECEIPT_ISSUER`, the same value on the API
  (the JWKS's `issuer`) and the worker (the payload's `iss`), checked against the contract's
  `ReceiptIssuer` (#278 7730570348, 7732495710).

### 2.2 Where the private key lives

- **Only** in two Render secrets on the **worker** service: `LEVYRAIL_RECEIPT_SIGNING_KEY` (the
  private key, PKCS#8 DER, base64) and `LEVYRAIL_RECEIPT_SIGNING_KID`. They are `sync: false` and
  absent on api, migrate and web; a `render.yaml` test pins that (C2). Generated off-line, kept in
  Render and the founder's password manager; never in the database, a log, chat, an issue or git.
- The worker's config loader reads them like every other secret: never logged, never in an error, a
  crash dump, `/ready` or an error serialiser; the loader's redaction test covers these paths (C4
  point 5).
- At start the worker derives the public key from the private key and reads the row of the
  configured `kid` (§2.3). It signs only when that row exists, its public key equals the derived
  one, its issuer equals the worker's configured issuer, and it is neither retired nor revoked.
  Otherwise it logs one line `receipt_signing_unavailable` with the `kid` and a reason code (never
  key material), and signing is off: other jobs run as before, and signing jobs wait (§2.5). A
  missing key is the same, with reason `not_configured` (local development and tests that do not
  sign).
- While signing is off the worker does not claim `receipt_sign` or `receipt_resign` jobs (they are
  left out of the kinds it passes to `claim_jobs`), so a waiting job is not claimed again and again.
  It checks the key row again at most every 10 minutes. A key retired or revoked while the worker
  runs is caught by `record_receipt_signature` (§2.4, refusal `receipt_key_unusable`); the worker
  then turns signing off the same way.
- Before storing a signature the worker **verifies its own JWS** with the published public key of
  that `kid` (C4 point 1). A signature that does not verify is never sent to the database.

### 2.3 Public keys: `receipt_signing_keys`

A global table (no `org_id`: the keys are Levyrail's, not a tenant's), one row per key:

| Column         | Notes                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `kid`          | primary key, format and hash checked as §2.1                                                   |
| `alg`, `crv`   | `EdDSA`, `Ed25519` (checks)                                                                    |
| `public_key`   | `bytea`, exactly 32 bytes                                                                      |
| `issuer`       | the `iss` this key signs for; the contract's `ReceiptIssuer` (labels ≤ 63, ≤ 267 in all, 0116) |
| `created_at`   | when the row was added                                                                         |
| `activated_at` | the earliest time the worker may sign with it; at least 24 hours after `created_at` (§2.6)     |
| `retired_at`   | set once; no new signature after it, old ones stay valid                                       |
| `revoked_at`   | set once; with `revoke_reason` ∈ `compromised`, `lost`, `other`                                |

- A global reference table, like `price_versions` (amended with PR 1, migration 0114): no
  row-level security, `SELECT` for `levyrail_app` (and `levyrail_worker`, which inherits it), no
  write privilege for any runtime role. `levyrail_auth` and `levyrail_ops` hold no table privilege
  at all, as their own tests pin; the JWKS route reads the table as `levyrail_app`. The keys are
  public, so row-level security would add nothing; the table is on the reviewed global list of the
  RLS smoke check. Rows are written only by three owner functions, executable by
  no runtime role and run by C2's ops script as the table owner, like `erasure_roots` (0108):
  `add_receipt_signing_key(kid, public_key, issuer, activated_at)`,
  `retire_receipt_signing_key(kid)` and `revoke_receipt_signing_key(kid, reason)`.
- A guard trigger keeps the table append-only: no `DELETE` or `TRUNCATE`; an `UPDATE` may only set
  `retired_at` or `revoked_at` (with its reason) from null, never change any other column or clear
  one. Setting either again changes nothing (the first time and reason stay).
- The 24-hour rule of §2.6 and its two exceptions are checked by a `BEFORE INSERT` trigger, not only
  by `add_receipt_signing_key`, so a direct insert by the owner obeys them too. The trigger sets
  `created_at` to the statement time, refuses a new row that is retired or revoked or whose
  `activated_at` is before `created_at`, and serialises the adds of one issuer.
- The JWKS route (C2) reads this table only. A key is listed from `created_at`, so verifiers that
  cache the JWKS see it before the worker uses it; its `status` is `revoked` if `revoked_at` is set,
  else `retired` if `retired_at` is set, else `active` (ADR-018 §5). `activated_at` may be in the
  future.

### 2.4 Signatures: `receipt_signatures`

| Column                                  | Notes                                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `id`                                    | primary key                                                                      |
| `org_id`                                | tenant; row-level security as every tenant table                                 |
| `action_id`                             | the action; same-tenant check against `actions`                                  |
| `receipt_version`                       | integer ≥ 1, as in the payload                                                   |
| `kid`                                   | references `receipt_signing_keys`                                                |
| `payload`                               | `bytea`, the exact JCS bytes that were signed (public data only, at most 16 KiB) |
| `payload_sha256`                        | `bytea`, 32 bytes, `sha256(payload)` (checked)                                   |
| `signature`                             | `bytea`, exactly 64 bytes                                                        |
| `basis_event_seq`, `basis_report_count` | integers: the action's content generation when the payload was built (§2.5)      |
| `signed_at`                             | `statement_timestamp()` of the write; not part of the payload (ADR-018 §2)       |

- Unique `(action_id, receipt_version, kid)`. Append-only (no `UPDATE`; `DELETE` only by erasure,
  §2.8). The protected header is not stored: it is fixed by the `kid` (ADR-018 §1), so the API
  rebuilds the compact JWS from `kid`, `payload` and `signature`.
- No runtime role may insert directly: no `INSERT` grant, and a `BEFORE INSERT` guard trigger
  refuses a row unless `current_user` is the function owner (the pattern of 0107; 0107's catalog
  invariant test is extended to this table). In PR 1, before the writer exists, the guard compares
  `current_user` with the table's owner, which is also the writer's owner. The same guard's delete
  branch lets a row go only while `levyrail.erasure` is on and the row's org is in
  `org_content_erasures`, as `erasure_apply` does (§2.8). The only writer is
  `record_receipt_signature(job, claim, payload, payload_sha256, kid, signature, now)`, owned by the
  table owner, `EXECUTE` revoked from `levyrail_app` and granted to `levyrail_worker` only (the
  pattern of 0106/0107). `now` is used only for the job claim; every other time below is
  `statement_timestamp()`, so a caller cannot backdate a signature into a key's active period. In
  one transaction it:
  1. checks the job claim (`assert_job_claim`, kind `receipt_sign` or `receipt_resign`), and takes
     the org and the action from the job row, never from the caller;
  2. takes both locks the action's writers use: the advisory lock of `lockAction`
     (`pg_advisory_xact_lock(hashtextextended(action_id::text, 0))`, also taken by
     `record_verification`) **and** the action row with `SELECT … FROM actions … FOR UPDATE`, which
     every other writer of a signed field holds while it commits (every `action_events` insert
     updates the row through `apply_action_event`; `report_execution_result`, the token and expiry
     functions and `note_execution_report` lock or update it too). Steps 5 and 6 therefore read one
     consistent state, and two workers cannot assign the same version. Under these locks it also
     refuses an action of an erased org (`receipt_org_erased`), a sandbox action and one whose
     execution is not closed, as `receipt_sign_input` does (no job is ever queued for them; 0117);
  3. checks `sha256(payload) = payload_sha256`, that `signature` is 64 bytes, and that `payload` is
     valid UTF-8 JSON of at most 16 KiB with no duplicate key in any object (the key count of every
     object as `json` equals its count as `jsonb`, so no verifier can read a different value than
     the database checked), whose bytes are exactly the JCS form of themselves (`receipt_jcs`, 0117:
     no space, keys in byte order, only the escapes a JCS encoder writes), with a string `iss` and
     `receipt_version` as plain digits. A stored payload is therefore always one a verifier accepts,
     and another key can always sign the same bytes (Opus review of PR 2b-ii, finding 5);
  4. checks the key at `statement_timestamp()`: the row exists, `activated_at` has passed, not
     retired, not revoked, and the payload's `iss` equals the key's issuer. The key row is read
     `FOR SHARE`, so a revocation waits for a signer in flight and the re-sign function (§2.7)
     never misses a row signed by a key revoked before that row committed;
  5. checks **what** was signed: the parsed payload, without `iss` and `receipt_version`, equals (as
     `jsonb`, so key order and spacing do not matter) what `receipt_sign_input` (§2.5) returns for
     this action after the lock; `action_id` and `schema` are therefore the action's and
     `levyrail.signed_receipt.v1`. The top-level keys are exactly ADR-018's allowlist, so no tenant,
     user, agent or key id can enter a payload by mistake;
  6. checks the version. The stored `receipt_version` is the one inside the payload bytes (C4 point
     1); `latest` is the highest stored version of the action (0 if none), and `basis` its current
     content generation (§2.5):
     - **new version** (kind `receipt_sign` only): `receipt_version = latest + 1`, the payload's
       content (without `iss` and `receipt_version`) differs from the latest stored one's, and
       `basis` is newer than the latest signature's `basis`
       (or there is none). Content that changed **without** a recorded source change is never signed
       as a new version: that is drift, refused for manual review (C4 point 3);
     - **same version, another key** (either kind): `receipt_version = latest`, the payload bytes
       equal the latest stored payload, and no signature of this version by this `kid` exists;
     - **already signed**: the latest version, with the same bytes and `kid`, is already stored (a
       reclaimed job after an expired lease);
     - **drift** (`receipt_drift`): `receipt_version` is `latest` or `latest + 1`, the content
       differs from the latest stored one's, and the job is `receipt_resign` or `basis` is not
       newer. Every other version (skipped, older, or the same content at a new number) is a plain
       error;
  7. checks that the org is not erased (`receipt_org_erased`), then inserts the row (with its
     `basis`); the erasure guard on the table (§2.8) repeats that check under the erasure gate, and
     its refusal (`LRE01 content_erased`) is mapped to `receipt_org_erased` inside the function;
     then it ends the job (`finish_job`). Step 6 reads stored signatures without row locks, so
     erasure's `DELETE` of them cannot form a lock cycle with a signer.
- Each refusal raises one of five codes (as `MESSAGE` with a fixed SQLSTATE per class: `LRR01`
  `receipt_already_signed`, `LRR02` `receipt_org_erased`, `LRR03` `receipt_content_changed`,
  `LRR04` `receipt_key_unusable`, `LRR05` `receipt_drift`), and the worker acts on the class:
  - `receipt_already_signed` (step 6) and `receipt_org_erased` (§2.8): the worker ends the job as
    done;
  - `receipt_content_changed` (step 5 differs: the action's content moved between the worker's read
    and the call): the worker ends the job without a signature; the change that moved the content
    has queued a new job (§2.5);
  - `receipt_key_unusable` (step 4): signing off (§2.2), the job is deferred;
  - `receipt_drift` (step 6, content changed without a newer `basis`; or a `receipt_resign` job
    whose bytes differ): the job ends without a signature, the worker logs `receipt_drift` with the
    action id, and the ops script lists these for manual review;
  - anything else (claim lost, malformed input): an error as for every job.
- **No `receipt_signed` event (a deliberate change from the interface 7636053647 §4, to be confirmed
  by C4).** The row is the record of the signing: it is append-only and changes no state of the
  action, so no `action_events` row is written, and the action's event list (and the public
  `events[]` of a `cms_post` receipt) does not change because a receipt was signed. Rule 3 is about
  a state change and its event; signing is not one. An `action_events` row would also re-enqueue the
  job it was written by (§2.5).
- Reads (0119, interface agreed with C2 on #278 7739598153): both receipts read inside one
  `withOrgSnapshot(orgId)` (REPEATABLE READ) read, so the signature list, the reason and the
  receipt body see one state: the private one under the session's org, the public one after the
  existing pre-tenant lookup of 0097 (which is not changed). `listReceiptSignatures` lists only
  that action's rows, under the org's row-level security, sorted as ADR-018 §2 says;
  `receipt_signatures` is never listed without an action id (C4 point 6).
  `receipt_unsigned_reason(action, issuer)` (SECURITY DEFINER, `EXECUTE` for `levyrail_app`,
  scoped with `app_org_visible`) gives ADR-018 §2's `unsigned_reason` from stored rows with the
  writer's own rules: `null` when the builder's content equals the newest stored payload's;
  `sandbox`; `held_for_review` for drift (content differs, basis not newer: what step 6 refuses as
  `receipt_drift`), a next-version payload over 16 KiB with that issuer, or a payload that cannot
  be built (a time with no payload form: `receipt_time` refuses it for the writer too, so the read
  says `held_for_review` instead of failing; C4 S1 on #1443); `before_signing_started`
  when there is no signature, no `receipt_sign` or `receipt_resign` job is queued or claimed (a
  pending job is signed once a key is usable, §2.5), and the action's last recorded change
  precedes that issuer's first `activated_at` (or it has no key); otherwise `not_signed_yet`. The
  issuer is the API's `LEVYRAIL_RECEIPT_ISSUER`; without it the API serves neither field (C2).
  An erased org's action gets none of these: the function refuses it (`LRR02`, as the writer
  does). The public receipt of it is not served (0097). The private one is still served, with
  `erased_at` and no content; it carries neither `signatures` nor `unsigned_reason`, as without
  an issuer, and the API does not call the function for it (an `LRR02` inside the receipt's read
  would fail the whole read). Cost on the public route, under its
  per-IP limit: one action; every read is by that action's id, its org's id or the issuer, with an
  index for each (`jobs_receipt_open_by_action` for a pending signing job), and nothing scans other
  actions (C4 7745660600, conditions 2 and 3; tested).

### 2.5 When a receipt is signed, and by whom

- Only the worker signs, as `levyrail_worker`, in a job of the new kinds `receipt_sign` (a change of
  the action) and `receipt_resign` (after a revocation, §2.7). The API never holds the key and never
  signs.
- **Sources of the signed fields** (ADR-018 §2). Every field is either fixed when the action is
  created or approved (`action_id`, `type`, `snapshot.hash`, `target.host`), or written by one of
  two kinds of row, each of which enqueues a job in its own transaction through an `AFTER INSERT`
  trigger with `ON CONFLICT DO NOTHING`:
  - `action_events`: `execution.status` and `closed_at`, `verification.status`, `evidence_level` and
    `checks[]` (the verification rows are cited by the verification event in the same transaction,
    0106). The trigger fires for `axis` `execution` with `to_status` in `SUCCEEDED`, `FAILED`,
    `UNKNOWN`, and `axis` `verification` with `to_status` in `VERIFIED`, `FAILED`, `UNKNOWN` (every
    verification conclusion, 0013);
  - `execution_reports`: `note_execution_report` (0056) sets `evidence_level` to `self_reported`
    without an event, so an insert into `execution_reports` enqueues too. The action's **content
    generation** (`basis`) is the pair (`basis_event_seq`: the `seq` of its latest `action_events`
    row; `basis_report_count`: the number of its `execution_reports` rows), compared in that order;
    both only grow, the two tables being append-only. A report that changes no field (a second
    report) still raises `basis`, so a drift on a path no trigger covers, coming after it, would be
    signed as a new version; the catalog test below is what keeps such paths from existing. PR 2
    adds a test per source: each change leaves exactly one queued job and a newer `basis`; and a
    catalog test that fails if a later migration writes a payload field from anywhere else.
- **`target.host`** (amends ADR-018 §2 and spec §6.6; C4 7733163522): the public host of the
  action's **site** `base_url`, through the one public-host rule (`receipt_public_host`, defined by
  the shared vectors of #1394), the host ASCII lower-cased and its port dropped. `cms_sites` is
  append-only (0013) except that an erasure rewrites `base_url` (0067), and an action's site is
  fixed at create, so the host is the same in every signed version (an erased org is never signed,
  §2.8). A host that is not public, and every action without a site (generic actions),
  give no `target` at all. Both receipts show this same value as `target.host`: the public receipt
  takes it instead of the host of the `public_url` evidence link, which stays a link; the private
  receipt gains it for a `cms_post` (C3 contract and spec, C2 route). `compareReceipt`'s strict
  rule then holds for both shapes. Every reader (API routes, UI, SDK) takes `target.host` from
  this builder (`receipt_payload_core`, or the stored signed payload), never recomputes it from
  `base_url`: `receipt_link_host` is a string rule, not a WHATWG URL parse, and the two can differ
  for URLs the HTTPS check on `cms_sites.base_url` admits (an empty port, a trailing-dot or
  short-form IPv4, percent-encoded or non-ASCII hosts; C4 S1 on #1405). The shared vectors of
  #1394 cover the host rule, not the URL-to-host step.
- **`schema`** is `levyrail.signed_receipt.v1` for every action today, with no `undoes` field:
  `actions.undoes_action_id` exists in no migration yet. ADR-020's migration that adds it must
  extend `receipt_payload_core` in the same PR (v2 = v1 plus `undoes`, ADR-020 §3.6), with a
  version test (C4 S2 on #1405).
- `jobs_one_open_per_action_kind` (0013: one queued or claimed job per action and kind) leaves out
  the two new kinds; instead a partial unique index allows at most one **queued** job of each of
  them per action. A claimed `receipt_sign` job and one queued behind it may coexist, so an event
  that arrives while a receipt is being signed never fails (it would otherwise abort the
  verification or execution that wrote it) and is never lost: the claimed job is refused with
  `receipt_content_changed` if the content moved under it (§2.4 step 2 and 5), and the queued job
  signs the newest content.
- Sandbox actions and actions of an erased org (§2.8) get no job, and `receipt_sign_input` and
  `record_receipt_signature` refuse an action of an org in `org_content_erasures`; sandbox actions
  are not signed in v1 (their receipt says `signatures: []`); ADR-018 may change that.
- `finish_job` refuses to cancel a `receipt_sign` or `receipt_resign` job except for its claim
  holder, so no API session can drop a signing. Since `levyrail_app` holds `INSERT` on `jobs` and
  `EXECUTE` on `claim_jobs`, a trigger on `jobs` (0115, `guard_receipt_jobs`) also lets only the
  table's owner insert a job of these kinds (the enqueue trigger and later owner functions; an API
  session could otherwise queue one that never runs and covers every later change), and only the
  worker claim one: the role in effect is `levyrail_worker`, or no role is set and the login is a
  superuser or a member of `levyrail_worker` (ADR-015 §2.4).
- `ops_snapshot` leaves these two kinds out of its overdue counts and `jobs_oldest_overdue_s`: they
  wait queued until the signer runs and whenever signing is off, which is not a stuck queue. The
  signer (PR 3) brings its own signal for the signing queue.
- `defer_job(job, claim, run_after)` (owner function, `EXECUTE` for `levyrail_worker` only, these
  two kinds only) puts a claimed signing job back to queued with a later `run_after`, for
  `receipt_key_unusable`. It first locks the action row `FOR UPDATE`, which every writer that
  enqueues holds (§2.4 step 2), then looks for a queued job in a later statement (a fresh snapshot),
  so it sees any queued job. This relies on `READ COMMITTED`, the isolation level of every
  runtime connection; under `REPEATABLE READ` the later statement would keep the first snapshot
  (C4 nit n1 on #1389). If a job of the same kind is already queued for the action (an event
  arrived meanwhile), it ends the claimed job as `done` instead, since the queued one covers it and
  the one-queued index would refuse a second. It is the only way a claimed job goes back to queued
  (the job guard of 0013 otherwise allows only `claim_jobs` and `finish_job`).
- `receipt_sign_input(job, claim)` (owner function, `EXECUTE` for `levyrail_worker` only) returns
  the allowlisted fields of ADR-018 §2 as `jsonb`, built from the action's rows, with every
  timestamp already formatted as the payload carries it. It is the only place the payload's content
  is chosen, and §2.4 step 5 compares against it.
- The worker's job: read `receipt_sign_input`, add `iss` and `receipt_version`, canonicalize with
  the one JCS implementation (location in ADR-018), compare with the latest stored payload (equal
  bytes and already signed by the configured `kid`: end the job, nothing to do), sign, verify its
  own signature (§2.2), call `record_receipt_signature`, and act on its refusal class (§2.4). With
  signing off the job is deferred one hour (`defer_job`), never cancelled, so a receipt is signed
  once the key is fixed. After an unknown outcome of the database call (a lost connection) the
  worker does not call again blindly: it reads `receipt_signatures` for that action, version and
  `kid` (a read-only reconciliation, rule 5). If the row is there the job is done; if not, and the
  job is still claimed by it, it calls again; a call that had committed would otherwise fail at the
  claim check, the job being already done.

**A second source (amended 24/12/2026, ADR-032 §3.6).** `verification_sign_input(verification_id)`
(C1) is the only builder of `levyrail.verification_receipt.v1`, an allowlist copy as
`receipt_sign_input` is. Its signatures go in `verification_signatures`, signed by the same worker
with the same keys, `kid` and issuer, from its own queue `verification_sign_jobs`; the rules of this
section (claim, lease, deferral on a missing key, read-only reconciliation after an unknown outcome)
apply to it unchanged. Nothing is built or signed for an erased org.

**A third and a fourth source (amended 25/12/2026, ADR-034 §3.3 and §4.2).** Two more builders (C1),
each an allowlist copy and the only builder of its schema, signed by the same worker with the same
keys, `kid` and issuer, under the rules of this section unchanged:

| Builder                                        | Schema                      | Queue                     | Store                     |
| ---------------------------------------------- | --------------------------- | ------------------------- | ------------------------- |
| `confirmation_sign_input(confirmation_id)`     | `levyrail.confirmation.v1`  | `confirmation_sign_jobs`  | `confirmation_signatures` |
| `evidence_pack_sign_input(kind, id, audience)` | `levyrail.evidence_pack.v1` | `evidence_pack_sign_jobs` | the manifest store        |

- **A confirmation's job** is queued in the transaction that writes its row and event (rule 3).
  `receipt_payload_sha256` is read from the stored canonical bytes of the confirmed receipt version,
  never rebuilt, so a re-signature of that version leaves it the same. For a verification,
  `receipt_version` is always `1`, and the builder refuses any other value;
  `receipt_payload_sha256` is the SHA-256 of the stored `verification_signatures.payload`, the
  same bytes for every `kid`.
- **A pack's job** is queued for each of its audiences (`private`, `private_withheld`, and
  `public` when the receipt is published) in the transaction that changes a row its list covers
  (rule 3). A change outside a tenant transaction, such as an anchor landing for a whole batch, is
  picked up by a worker sweep that queues the jobs of the receipts in that batch. Until a job has
  run, the pack serves its list unsigned (ADR-034 §4.2). At most one is queued per
  `(kind, id, audience)`.
- **Re-signing after a revocation** (§2.7) covers both kinds, as it covers receipts.
- Nothing is built or signed for an erased org, and both builders refuse it as
  `receipt_sign_input` does.

### 2.6 Rotation

1. Generate the new key off-line; add its row with `activated_at` at least 24 hours ahead. The
   function refuses less, with two exceptions on purpose: the first key of an issuer (no verifier
   can have cached a JWKS for it), and a key added when every other key of that issuer is revoked
   (§2.7).
2. After `activated_at`, set the two Render secrets to the new key and `kid` and redeploy the
   worker.
3. Check that a new signature carries the new `kid`; then `retire_receipt_signing_key(old)`. A
   worker still configured with the old key stops signing (jobs wait), it never signs with a retired
   key.

Old signatures stay valid; verifiers report `valid_key_retired` (ADR-018 §6).

### 2.7 Revocation

- `revoke_receipt_signing_key(kid, reason)` sets `revoked_at`; the worker refuses the key from then
  on; the JWKS lists it as `revoked`, so a verifier holding an old JWS reports `key_revoked`.
- On compromise a new key may be added with `activated_at = now` (the 24-hour rule is waived only
  when every other key of that issuer is revoked first), then the secrets are switched as in §2.6.
- Re-signing: an ops function enqueues one `receipt_resign` job for every action whose **latest**
  `receipt_version` has signatures, none of them by a key that is not revoked, in an org that is not
  erased (a v1 signed by a retired key does not hide a v2 signed only by the revoked one). It never
  touches an action that was never signed (no back-signing in v1, ADR-018 §7) or an erased org's
  action (§2.8). The job recomputes the payload from the database, never from the old bytes or
  signature (C4 point 3), and may only store a row at the latest version with equal bytes and a new
  `kid` (§2.4 step 6). If the bytes differ, the job ends without a signature with `receipt_drift`;
  the ops script lists these actions for manual review. They are never silently signed as a new
  version. A re-sign job stores the same bytes, so it needs an active key of the **same issuer**
  as the stored payload: the new key is added (§2.6) before the function runs. A drift entry whose
  action has since been signed at a newer version by a key that is not revoked (a `receipt_sign`
  job queued during the outage ran after the re-sign job) needs no review; the ops script leaves
  it out. The function (`queue_receipt_resign(limit)`, 0118, owner only) works in batches: it
  starts from the revoked keys' signatures and takes at most `limit` actions (default 500) in
  action id order. It skips an action whose re-sign job is queued or claimed, and one whose re-sign
  job created after that revocation has ended (it ended without a signature: drift, held for
  review), so repeated calls converge. It locks its batch `FOR KEY SHARE` in id order before it
  inserts, so a `defer_job` in flight and the run never wait on each other in a cycle, and returns
  the number it queued. The ops script calls it, each call in its own transaction, until it
  returns fewer than `limit` (C4 S2, S3, S4 on #1436). It refuses any caller
  that is not `READ COMMITTED` and runs in its own `READ COMMITTED`
  transaction after the revocation has committed: the writer reads the key row `FOR SHARE` (§2.4
  step 4), so the set it selects can no longer grow. For the same reason it never runs inside the
  revocation's own transaction: a signer in flight takes the action locks before the key row
  `FOR SHARE`, so a transaction that holds the revoked key row and then queues jobs for those
  actions could wait on a signer that waits on it (C4 nit on #1429).
- An issuer change cannot re-sign old receipts. The stored payload's `iss` is part of its bytes, so
  a key of a new issuer gives other bytes for the same content at the latest version: the writer
  refuses that as a plain "version out of order" error (not drift, the content being equal), and
  the job is retried until it is ended by hand. Re-signing after a domain change is therefore not
  supported in v1. The ops script runs the function only when a non-revoked key of the stored
  payload's issuer is active (C4 nit on #1429).
- A stored signature that does not verify (C4 S3 on #1429). The writer checks only that the
  signature is 64 bytes and trusts the worker, which verifies its own JWS with the published key
  before sending it (§2.2). If a faulty worker still stores a wrong signature, that row stays for
  (action, version, `kid`): the table is append-only, and every retry with that key ends as
  `receipt_already_signed`. Verifiers report `invalid_signature` for that entry. The only repair is
  the revocation path above: switch to a new key and revoke the faulty `kid` (as for a compromise,
  since every signature by it is suspect), then run the re-sign function. It covers exactly these
  actions, whose latest version then has no signature by a key that is not revoked, and the fresh
  key adds a correct signature over the same bytes. A wrong signature by a key that stays in use is
  not repaired; the worker's self-check is the control that keeps it from happening.

### 2.8 Erasure

`erasure_apply` deletes the org's `receipt_signatures` rows (their payload holds the target host and
check times). `receipt_signatures` carries the erasure guard `zz_erasure_guard('refuse')` (0065,
`erasure_pass`) like every other content table, so a signature insert and an erasure of the same org
are serialised the same way: an insert that would commit after the erasure is refused, and no
signature of an erased org survives. The table joins the erasure completeness test.
`erase_account`'s refusal `refused_active_actions` (0068, 0108: any queued or claimed job) leaves
these two kinds out, so an erasure is never blocked by signing, for example while signing is off for
days. The erasure does not touch jobs (0068's lock order keeps no row of `jobs` or `actions` in it):
a signing job of an erased org stays queued or claimed until the worker runs it,
`receipt_sign_input` refuses it (`receipt_org_erased`), and the worker ends it as done. A JWS
already given out stays verifiable off-line; that is inherent in a signature.

### 2.9 Wording

As ADR-018 §8: "Signed by Levyrail" means Levyrail recorded this receipt. Never "verified" for a
state that is not `VERIFIED` (rule 6); no compliance, tax or legal claim (rule 10).

## 3. Residual risks (for the audit of 24/12, docs/audit/scope.md §4)

1. **The worker holds the key and also makes external calls.** A remote code execution in the worker
   (an adapter, a parser of a response) could read the key and sign anything. Accepted for v1; a
   separate signing service is the fix if the audit finds it necessary (C4 point 5).
2. **The database owner can write any key row** and, by editing the action's rows, change what
   `receipt_sign_input` returns. Signatures attest what Levyrail recorded, not that it is true.
3. **Erased orgs' JWS stay valid off-line** (§2.8).

## 4. Tests (two tenants and two sites wherever tenant data is touched)

1. Key table: `kid` hash mismatch, wrong length, `alg` or `crv` refused; no runtime role (app, auth,
   ops, worker, public) can write it or execute the three key functions; update of any column except
   `retired_at`/`revoked_at` from null, and every delete, refused; the 24-hour rule and its two
   exceptions (first key of an issuer; every other key revoked).
2. `record_receipt_signature`: only `levyrail_worker` may execute it; `levyrail_app` cannot, and no
   role can insert into `receipt_signatures` directly, not even the worker's role (the guard
   trigger; 0107's catalog invariant test covers the table). Refused: wrong job kind or claim; hash
   mismatch; 63- or 65-byte signature; a duplicate key in any object; unknown, not yet active,
   retired or revoked key, also with a backdated `now`; `iss` of another issuer; payload that
   differs in any allowlisted field from `receipt_sign_input`; an extra top-level key (for example
   `org_id`); version skipped, reused with other bytes, or reused with the same `kid`; a new version
   with no newer `basis` (`receipt_drift`); the same version, bytes and `kid` twice
   (`receipt_already_signed`); a new version from a `receipt_resign` job. Each refusal raises its
   class's code. Accepted: version 1; version 2 after a change with its event; same version, same
   bytes, another `kid`.
3. Attacks (also on Codex's list): the signature of receipt X stored or shown for receipt Y; version
   1's signature on version 2; a `kid` swap; one byte of the payload changed. Each is refused by the
   database or reported by the verifier library on the shared test vectors (ADR-018 §6).
4. Two tenants: org B's session sees none of org A's signatures; the public read of A's published
   receipt returns only that action's rows; an unpublished or another org's action returns the
   generic `404` with no signature.
5. Worker: a garbage signature (the signer stubbed to return random bytes) is never recorded; no
   key, a mismatched key, a retired or revoked key: nothing signed, other jobs still run, signing
   jobs are not claimed (no growing claim count); a key revoked while the worker runs turns signing
   off and defers the job; an unknown outcome of the call is reconciled by a read, never a blind
   second call; the key never appears in logs, errors, crash output or `/ready`.
6. Enqueue: each terminal execution event and each verification event leaves exactly one queued
   `receipt_sign` job, in the same transaction; a rollback leaves none; a sandbox action and an
   erased org's action get none. **An event while a job is claimed**: the event's transaction
   commits, a second job is queued, the claimed job is refused with `receipt_content_changed`, and
   the newest content ends up signed. A late `execution_reports` row after signing at `UNKNOWN`
   enqueues a job and signs a new version (no false drift). No API session can cancel a signing job.
   `defer_job` with a job already queued behind, also one whose transaction commits while
   `defer_job` runs, ends the claimed one as done and raises no error.
7. Revocation: the re-sign function enqueues only actions that were signed, only by revoked keys, in
   orgs not erased; re-sign with equal bytes stores a new row at the same version; with different
   bytes stores nothing and logs `receipt_drift`.
8. Erasure removes the org's signatures and leaves the other org's; it succeeds while signing jobs
   are queued or claimed and signing is off; a signature insert concurrent with the erasure leaves
   no row (erasure guard); erasure while a signing job is claimed does not deadlock; the job of an
   erased org is then ended by the worker with `receipt_org_erased`.

## 5. Plan (each PR is `core`; C4 is the gate)

1. Migration: `receipt_signing_keys`, its guard and three key functions; `receipt_signatures` with
   row-level security, same-tenant check, append-only guard and erasure guard; erasure. Tests 1, 4
   (table part), 8.
2. Migration: job kinds `receipt_sign` and `receipt_resign` with their unique index, the enqueue
   trigger, `finish_job`'s refusal, `defer_job`, `receipt_sign_input`, `record_receipt_signature`,
   the public lookup's signatures, the re-sign ops function and the narrowed
   `refused_active_actions` check. Tests 2, 3 (database part), 4, 6.
3. Worker: config and key check (§2.2), the signing job with self-verification. Tests 3, 5, 7.

In parallel: C2's `render.yaml`, ops script, runbook and JWKS route; C3's spec, contract,
canonicalizer and verifier libraries. Code starts after the reset of 16/12 14:00, after ADR-017's
two migration PRs; migration numbers are the next free ones at that time.

## 6. Rejected

- **Key in the database** (encrypted with a server secret): a database dump plus one secret would
  sign anything; the gain (rotation without a deploy) is small.
- **Signing in the API at read time:** the API would hold the key and sign on every read; a
  signature would no longer be a fixed record.
- **The database verifies the signature** with an extension: none is available on Render's
  PostgreSQL; the worker's self-check plus the content check of §2.4 step 5 cover the same risk.
- **One key per tenant:** more keys to rotate and nothing a verifier gains; tenant data is not in
  the payload.
