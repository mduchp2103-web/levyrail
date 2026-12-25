# ADR-035 — Dual anchoring: a qualified RFC 3161 timestamp on the day's root, and the public roots page

- Status: **Accepted** by the maintainer (levyrail-ops #4 7989291432 point 1), with the §11 decisions
  recorded there; the gates' findings are folded in (C9 7988613327, C13 7989219869). Must-have 4
  before Product Hunt (7886360251); owner C1 (7987562826 point 4)
- Date: 2026-12-23
- Amended 2026-12-24 (§4, the database as built in PR 2; levyrail-ops #4 8017392141): the
  worker's reads, the state events table, the attempt's job, the enqueue, the ops series. Needs
  maintainer approval for the ops series point (who ran it is not in the database).
- Ticket: must-have 4 ("dual anchoring") · hard rules 3, 5, 6, 8, 10 and 16
- Builds on:
  - ADR-023 (the day's Merkle tree, `anchors[]` on the receipt, the Base and Solana records);
  - ADR-018 and ADR-018a (the signed receipt and its signer);
  - ADR-019a §4 (Base Builder Codes, ERC-8021);
  - ADR-034 §4 (the evidence pack, whose `anchors/<period>.tst` this ADR fills).
- Scope of the feature list (7987562826 point 2, group B): "daily anchor on Base with inclusion
  proof, public roots page and 'View on Basescan'; qualified timestamp". Point 3: Base is the only
  chain for now; Solana stays in the code and off by configuration; the Base anchor transactions
  carry Levyrail's Builder Code.
- Amends, once accepted:
  - ADR-023 §4.1: an `anchors[]` entry gains `timestamp` (§3);
  - ADR-023 §5.1: a Base anchor transaction's data may end with one ERC-8021 suffix (§5);
  - ADR-023 §6: two more global tables (the timestamp attempts and their state events) and one
    more job kind in the anchor queue (§4);
  - ADR-023 §5.3 item 4, for the manual timestamp series only: the database does not record who
    started it (§4);
  - api-spec: two public routes (§6).
- Does not change: the leaves, the tree, the batch rule, the `LRA1` record's 44 bytes, or any
  signed payload. Rule 8: the receipt and the spec change additively, and the contract PR lists it.
- Owners of what follows:
  - C1: this ADR, the migration and functions (§4), the worker's `anchor_timestamp` job (§3) and the
    Builder Code suffix on the Base send (§5);
  - C3: the contract (`timestamp` on `anchors[]`, the public anchor routes in OpenAPI), the
    verifier libraries' checks of §3.4 and §5 with shared vectors;
  - C2: the public routes (§6), `render.yaml`, and the runbook for the timestamp authority account;
  - C8: the roots page and "View on Basescan" (§6.2);
  - C13: the gate for every part (signing, anchoring, timestamps), with C9 for the public text.

## 1. Context

ADR-023 anchors each UTC day's signatures as one Merkle root, written on chain. Every receipt that
is in a batch carries its inclusion proof (`anchors[]`: salt, path, root, and each chain's
transaction). That is the first anchor. It is public and independent of Levyrail, but a European
buyer and their lawyers do not read a chain: they read an eIDAS timestamp, and the EU's own DSS
validator checks one.

The second anchor is an **RFC 3161 timestamp from a qualified trust service provider** on the same
root. An eIDAS qualified electronic time stamp has a legal presumption of the accuracy of its date
and time and of the integrity of the data it is bound to (Regulation (EU) 910/2014, Art. 41(2)).
Whether a given stamp is qualified is not Levyrail's statement: it follows from the authority's
listing in the EU trusted lists, and DSS reports it (ADR-034 §4.4).

The two anchors fail independently: a chain fork, a lost RPC or a closed provider affects one,
never both. Neither replaces the receipt's own signature; each proves only that the root existed
by a time.

## 2. Decision in one paragraph

Once a day, after the batch is built, the worker asks one configured timestamp authority (TSA) for
an RFC 3161 token over the SHA-256 of the 32-byte root. It records the request before sending,
checks the answer fully before storing it (§3.3), and stores the token in a new global table. The
receipt's `anchors[]` entry shows the stamp's state and time; the token itself is served by a new
public route per day and goes into the evidence pack as `anchors/<period>.tst`. A public page lists
every day's root with its Base transaction ("View on Basescan") and its timestamp. The Base anchor
transaction carries Levyrail's Builder Code as an ERC-8021 suffix after the unchanged `LRA1`
record.

## 3. The timestamp

### 3.1 What is stamped

- **The message is the root as 32 raw bytes.** The request's `messageImprint` is
  `SHA-256(root)`, algorithm `id-sha256` (2.16.840.1.101.3.4.2.1). This matches ADR-034 §4.4: DSS
  is given `anchors/<period>.root` (the 32 bytes) as the original document and `.tst` as a
  detached timestamp, and computes the same hash.
- **One stamp per batch,** that is per UTC day with signatures. A day with no batch has no stamp,
  as it has no chain record (ADR-023 §3).
- **No tenant data reaches the authority:** a hash of a root of salted leaves (ADR-023 §2.1). The
  authority learns only that Levyrail asked for a stamp at that time.

### 3.2 The request

- `TimeStampReq` version 1, with:
  - `messageImprint` as above;
  - `nonce`: 64 random bits from a CSPRNG, fresh per attempt, recorded before sending;
  - `certReq`: `TRUE`, so the token carries the authority's certificate;
  - `reqPolicy`: the configured policy OID when the authority requires one for its qualified
    service (`LEVYRAIL_TSA_POLICY_OID`), else absent;
  - no extensions.
- Sent as `POST` with `Content-Type: application/timestamp-query` over HTTPS to the one configured
  URL (`LEVYRAIL_TSA_URL`). Credentials, if the authority needs them, are a `sync: false` secret on
  the worker only (`LEVYRAIL_TSA_AUTH`), never logged; no URL or credential is stored in a row, an
  event or a log line (as ADR-019 §2.6).
- Through `bounded-http` (timeout 15 s, response capped at 64 KiB, no redirect).
- **Rule 5 does not forbid a retry here, and why.** A timestamp request changes nothing at a
  customer or provider of the customer. A second request gives a second, equally valid token over
  the same root, and costs one more stamp. The attempt is still recorded before the call (§4) so
  every request, and its cost, is accounted for; a timed-out attempt is `unknown` and the next
  attempt is a new request with a new nonce. At most 5 attempts per series, spaced 5, 15, 60 and 240
  minutes; after the fifth the batch's stamp is `failed` with an alert, and an operator may start
  another series by hand after each `failed` (`record_anchor_timestamp_manual`, §4).

### 3.3 Checking the answer before it is stored (rule 6)

The worker stores a token only when all of these hold; otherwise the attempt ends `rejected` with
a closed reason and no token is stored:

1. `PKIStatusInfo.status` is `granted` (0) or `grantedWithMods` (1); anything else is
   `tsa_refused`; the worker logs the status code, and neither the code nor the text is stored.
2. The token is a CMS `SignedData` with exactly one `SignerInfo`, and its encapsulated content
   type is `id-ct-TSTInfo`: else `malformed_token`.
3. `TSTInfo.messageImprint` equals the request's (algorithm and hash): else `imprint_mismatch`.
4. `TSTInfo.nonce` equals the request's: else `nonce_mismatch`.
5. `TSTInfo.policy` equals `LEVYRAIL_TSA_POLICY_OID` when that is set: else `policy_mismatch`.
6. `genTime` is within 10 minutes of the worker's clock at receipt, and not before the batch's
   `built_at`: else `time_out_of_range`. The rule is decided by the value, not by how the token
   wrote it: a `genTime` whose sub-second part is zero (`gen_time = date_trunc('second', gen_time)`)
   is compared with `built_at` truncated to the whole second, so a batch stamped in the second it was
   built passes; any other `genTime` is compared exactly. The module and the SQL of §3.4 use this one
   definition (levyrail #2029, #2038).
7. **What is signed** (C13 B2). Each with its own reason, never left to one library call's
   defaults:
   1. the `SignerInfo` has signed attributes: else `no_signed_attributes`;
   2. its `content-type` attribute is `id-ct-TSTInfo`: else `bad_content_type`;
   3. its digest algorithm is SHA-256 or stronger (SHA-1 and MD5 refused): else `weak_digest`;
   4. its `message-digest` attribute equals that digest of the encapsulated `TSTInfo` DER: else
      `digest_mismatch`;
   5. a `signingCertificateV2` (ESSCertIDv2, RFC 5816) or `signingCertificate` (ESSCertID, RFC 3161
      §2.4.1) attribute is present, and its first certificate hash matches the carried signer
      certificate (issuer and serial too, when given): else `signer_cert_mismatch`;
   6. the signature verifies over the DER of the signed attributes with that certificate's key:
      else `bad_signature`;
   7. that certificate's extended key usage is exactly `id-kp-timeStamping`, marked critical (RFC
      3161 §2.3): else `bad_eku`.
8. That certificate chains to one of the trust anchors in `LEVYRAIL_TSA_TRUST` (PEM, public data;
   the authority's published root or issuing CA) and is valid at `genTime` by its dates: else
   `untrusted_tsa`. **Revocation is not checked by the worker** (C13 S2): no OCSP or CRL request is
   made in this version. DSS checks it when a person validates the pair, from the EU trusted
   lists; §8 names what that leaves.

Levyrail does **not** decide whether the stamp is qualified. It records what it checked, and the
product says "dated by <authority> at <time>"; "qualified" is DSS's conclusion from the EU trusted
lists (ADR-034 §4.4), never a field Levyrail sets.

The parsing and checks run in the worker with a maintained ASN.1/CMS library (proposed:
`pkijs` with `asn1js`, pinned). C13 gates the choice and reviews the check code.

### 3.4 On the receipt

Each `anchors[]` entry (ADR-023 §4.1) gains one key, `timestamp`, for the entry's period:

```json
"timestamp": {
  "status": "stamped",
  "gen_time": "2026-12-24T00:16:31.000Z",
  "tsa": "CN=Example Qualified TSA 01, O=Example, C=EU",
  "token_sha256": "<64 lower-case hex>"
}
```

- `status`: `pending` (no stored token yet, including attempts in progress, `unknown` and
  `rejected` ones), `stamped`, or `failed` (five attempts without a stored token). With `pending`
  and `failed`, `gen_time`, `tsa` and `token_sha256` are `null`.
- `gen_time` is `TSTInfo.genTime` in the format of ADR-018 §2, milliseconds included as given or
  `.000`.
- `tsa` is the signer certificate's subject as an RFC 4514 string. The worker escapes every
  character outside printable ASCII (RFC 4514 `\XX` hex escapes, control characters included)
  and refuses a result longer than 256 characters (`malformed_token`) before it is stored; the
  table checks the same, and every page escapes it again for display.
- `gen_time` and `tsa` are, like the rest of `anchors[]`, outside the receipt's signature: they are
  Levyrail's statement of what its worker checked (§3.3), not a signed claim.
- `token_sha256` is the SHA-256 of the stored token's DER, so a reader can match it to the token
  served by §6.1 or found in a pack.
- Like the rest of `anchors[]`, it is outside the receipt's signature (ADR-023 §4.1). The verifier
  libraries check, when given the token: its DER hashes to `token_sha256`, its
  `messageImprint` is `SHA-256(root)`, and its `genTime` equals `gen_time`. They do **not** check
  the CMS signature or the authority's chain; that is DSS's job.
  - **Their answer is closed** (C13 S1): `timestamp: "matches_receipt"` when those three hold,
    `"mismatch"` when one does not, and `"absent"` with no token. Never `valid`, never
    "qualified". The README says: "this checks the token belongs to this root; check its signature
    with the EU DSS validator."
  - A vector: a token re-signed by an unrelated key with the same imprint and `genTime` gives
    `matches_receipt`, so no reader takes it for a signature check.
- A receipt with `anchors: []` has no timestamp either.

## 4. Database (C1)

**`receipt_anchor_timestamps`**, global like `receipt_anchor_batches` (ADR-023 §6): no `org_id`,
hashes and the authority's public token only. RLS on, with no policy and no grant: as for
`receipt_anchor_attempts`, the worker reads what it needs through owner functions
(`anchor_timestamp_input`, below), not through a `SELECT` policy. Writes by owner functions only.
The API reads it only through the receipt function and `public_anchor_periods` (§6.1).

| Column            | Notes                                                                   |
| ----------------- | ----------------------------------------------------------------------- |
| `batch_id`        | the batch (one root)                                                    |
| `attempt`         | 1, 2, …; `(batch_id, attempt)` unique                                   |
| `nonce`           | the request's 64-bit nonce, as `bytea` of 8                             |
| `requested_at`    | set by the database when the attempt is recorded, before the call       |
| `outcome`         | `null` until settled, then `stamped`, `rejected` or `unknown`           |
| `reason`          | a closed code of §3.3 for `rejected`; `timeout`/`network` for `unknown` |
| `token`           | DER, at most 16 KiB; only with `stamped`                                |
| `token_sha256`    | of `token`                                                              |
| `gen_time`, `tsa` | from the checked token; `tsa` printable ASCII, at most 256 characters   |
| `made_by`         | `worker` or `ops`, a closed code; never a person's id                   |
| `job_id`          | the anchor job that recorded the attempt                                |

- Append-only, except that `outcome`, `reason`, `token`, `token_sha256`, `gen_time` and `tsa` are
  set once, together, from `null` (a `BEFORE UPDATE` trigger as on `receipt_anchor_attempts`).
- At most one `stamped` row per batch (a partial unique index); later attempts are refused once one
  is stamped. `gen_time` is finite.
- **The state events** go to a second global table, `receipt_anchor_timestamp_events`
  (`batch_id`, `seq`, `state` `pending`|`stamped`|`failed`, `attempt`, `made_by`, `recorded_at`),
  append-only like `receipt_anchor_events`, which cannot hold them without loosening its checks and
  its attempt foreign key. RLS on, no policy and no grant, as the attempts table. An `ops` event is
  `pending` only and starts a new series; its `attempt` is the batch's last attempt before it.
- **Functions** (owner, `EXECUTE` to `levyrail_worker`, the claim checked as in ADR-018a §2.4):
  - `record_anchor_timestamp_attempt(job, claim, nonce)` → the attempt number; refuses when the
    batch already has a `stamped` row, when its last attempt is not settled yet (the refusal names
    that attempt), or when the current series has 5 attempts. Every recorded attempt counts, settled
    or not, since each may have been answered and paid;
  - `settle_anchor_timestamp(job, claim, attempt, outcome, reason, token, gen_time, tsa)`: checks
    in SQL what it can without parsing CMS: the outcome and reason are of the closed sets; a
    `stamped` row has a token of at most 16 KiB and its `token_sha256` is computed here;
    `gen_time` is not before the batch's `built_at`, by the rule of §3.3 6
    (`date_trunc('second', built_at)` when `gen_time = date_trunc('second', gen_time)`, exact otherwise). It writes the state event and, for
    `unknown` or `rejected` under 5 attempts, defers the job to the next attempt (§3.2's spacing),
    in the same transaction (rule 3); otherwise the job ends.
    Only the job that recorded the attempt may settle it, with any outcome; that includes the same
    job claimed again after its lease lapsed, so the job's lease must exceed the request timeout of
    §3.2. A different job of the batch may settle it only as `unknown` (`timeout`), and only 60
    seconds after `requested_at` (four times that timeout), so a second job never closes an attempt
    whose request may still be answered. A `stamped` settle that
    SQL refuses (for example by `gen_time`) leaves the attempt open; the worker then settles it
    `rejected` with the reason. The status code of `tsa_refused` is logged by the worker, not stored;
  - `anchor_timestamp_input(job, claim)`: the batch's root, `built_at` and its open attempt, if
    any, for the worker (`levyrail_worker` only);
  - `enqueue_anchor_timestamp(job, claim, batch)`: under the live `anchor_build` claim, queues the
    `anchor_timestamp` job of a batch whose `build_job_id` is that job; refused when the batch
    already has a timestamp job or attempt; see Jobs;
  - `record_anchor_timestamp_manual(batch)`: starts a new series of 5 after `failed`, with its
    `ops` event. Its `EXECUTE` goes to `levyrail_ops` only (0046), never to `levyrail_app` or
    `levyrail_worker`, and it is run from an ops script, never from an API route. The series' rows
    say `made_by = ops`. The function takes no person: unlike `record_anchor_manual` (ADR-023
    §6.1), whose `made_by` holds the operator's label, this table's `made_by` is a closed code, so
    that no global row holds a person's id that erasure cannot reach. The database therefore does
    not record who started a series; the ops script prints it (time, operator label, batch) and the
    runbook keeps that line. Starting a series changes no receipt and costs at most 5 stamps.
- **Jobs:** a new kind `anchor_timestamp` in the anchor queue (ADR-023 §6, one queued per key, the
  key being the batch). The database does not know whether `LEVYRAIL_TSA_URL` is set, so the
  worker that built the batch calls `enqueue_anchor_timestamp` with the batch id
  `record_anchor_batch` returned, in one explicit transaction with it (rule 3: both commit or
  neither), when the URL is set; `record_anchor_batch` keeps its signature. With it
  unset the worker logs `anchor_tsa_off` at start and no job is enqueued (the receipt then shows
  no `timestamp` key at all, not `pending`). A worker that claims an `anchor_timestamp` job while
  `LEVYRAIL_TSA_URL` is unset (a job queued before the URL was removed, the no-go of §10) records
  no attempt and makes no call: it defers the job, and the day stays `pending` until the URL is
  set again.
- **Erasure:** nothing to do. Neither table holds tenant data, as the batch row (ADR-023 §6).
- **The receipt function** that builds `anchors[]` reads the batch's `stamped` row, or the latest
  state event, to fill §3.4; with no event, `pending` when the batch has an `anchor_timestamp` job
  or an attempt, and no `timestamp` key when it has neither.

## 5. The Base anchor transaction carries Levyrail's Builder Code

- **The data becomes** `LRA1 record (44 bytes, unchanged, ADR-023 §5.1) ‖ ERC-8021 suffix`. The
  suffix is Schema 2 as ADR-019a §4, with Levyrail as the app (`a`) and no other code. The code is
  public and comes from `LEVYRAIL_BASE_BUILDER_CODE` (worker configuration, never a request or a
  tenant); unset, no suffix is added and anchoring works as today.
- **The record's tag stays `LRA1`**, because its 44 bytes do not change. What changes is what may
  follow them. The verifier rule (amends ADR-023 §4.2 and §5.1):
  - the first 44 bytes are the record, read exactly as now;
  - the rest is empty, or exactly one well-formed ERC-8021 suffix that ends the data;
  - anything else after the record is `wrong_data`, the result both libraries return today
    (`packages/sdk-ts/src/anchor/onchain.ts:265`, `sdks/python/src/levyrail/_anchor_onchain.py:305`).
    The ADR-023 §4.2 amendment names `wrong_data`.
- **Order (C13 B1).** Both libraries on main compare the whole calldata with the 44-byte record, so
  a suffix sent before they accept it would make every new anchor `wrong_data`. So:
  - PR 5's suffix rule (C3) merges before PR 4 (C1) goes live;
  - until then `LEVYRAIL_BASE_BUILDER_CODE` stays unset in every environment, and the anchor ships
    without a suffix (the maintainer: the anchor does not wait, 7989291432 point 1);
  - neither package is published yet, so main is the only reader to fix.
- Records already on chain (no suffix) verify unchanged. The shared vectors gain a record with a
  suffix, one with two suffixes, one with trailing garbage, and one with a suffix that does not end
  the data.
- **Solana** is unchanged and off by configuration (`LEVYRAIL_ANCHOR_CHAINS` without a Solana id),
  per 7987562826 point 3. Its code and tests stay.
- The suffix adds a few dozen bytes of calldata, once a day; the fee cap of ADR-023 §5.3 is
  unchanged.

## 6. The public roots

### 6.1 Routes (C2; no credential; `Cache-Control: public, max-age=300`; rate-limited)

- **`GET /public/anchors?before=<YYYY-MM-DD>&limit=<1..100>`**, newest first: per day `period`,
  `tree_size`, `root`, `chains[]` (as ADR-023 §4.1: `chain`, `status`, `tx`, `block`,
  `block_time`) and `timestamp` (§3.4). No leaf, salt, path or tenant data: only what is already
  public on chain or in a receipt.
- **`GET /public/anchors/{period}`**: the same object for one day; `404` for a day with no batch.
  `{period}` matches `^[0-9]{4}-[0-9]{2}-[0-9]{2}$` exactly, and the suffix (`.tst`, `.root`, or
  none) is picked explicitly; anything else, `2026-12-24.tst.root` included, is `404` (C13 nit).
- **`GET /public/anchors/{period}.tst`**: the stored token's DER, `404` until stamped. RFC 3161
  registers a media type only for the whole response (`application/timestamp-reply`), so the token
  alone is served as `application/octet-stream` with `Content-Disposition: attachment;
filename="<period>.tst"`.
- **`GET /public/anchors/{period}.root`**: the 32 raw bytes, so a person can give DSS the same two
  files as in a pack.
- **Details fixed by the contract (PR 1, 24/12):** the list answers `{ "periods": [...] }`, the days
  strictly before `before` (all days when it is absent), newest first, `limit` 25 when absent as
  every list (spec §1.9); a malformed or unknown parameter is `400 validation_failed`. The `.root`
  file is served as the `.tst` one (`application/octet-stream`, `Content-Disposition: attachment;
filename="<period>.root"`), and both send `X-Content-Type-Options: nosniff`.
- The API reads these through one `SECURITY DEFINER` function, `public_anchor_periods(before,
limit)`, granted to `levyrail_app`, because `receipt_anchor_events` has no app grant (ADR-023
  §6). `levyrail_worker` inherits it through `levyrail_app` (0107), which is harmless: its output
  is public.

### 6.2 The page (C8)

- `/anchors` on the app's origin: a table of the days, newest first, with the root (shortened, with
  a copy button), the tree's size bucket, the Base status and **"View on Basescan"** linking to
  `https://basescan.org/tx/<tx>` for `eip155:8453` (`https://sepolia.basescan.org/tx/<tx>` for
  `eip155:84532`; no link for any other chain or while `tx` is `null`), and the timestamp's time
  and authority with links to download the `.root` and `.tst` files.
- One fixed line above the table (C9 S1, 7988613327): "Each root covers the signatures added to
  that day's batch; one made just before midnight UTC can be in the next day's root. A receipt's
  own page shows which root holds it." Completeness is never claimed (ADR-023 §2.2, §4.3), and a
  root also holds leaves that are not receipts (ADR-032, ADR-034).
- **Fixed words for every state** (English; the UI translates), so no state is shown as blank:

  | Field and state                           | Text                                    |
  | ----------------------------------------- | --------------------------------------- |
  | chain `anchored`                          | "Anchored on <chain> on <date>"         |
  | chain `pending`                           | "Anchoring on <chain>: in progress"     |
  | chain `unknown`                           | "Anchoring on <chain>: held for review" |
  | `timestamp.status` `stamped`              | "Dated by <tsa> at <gen_time>"          |
  | `timestamp.status` `pending`              | "Not dated yet"                         |
  | `timestamp.status` `failed`               | "Dating failed; held for review"        |
  | no `timestamp` key (the authority is off) | "No timestamp for this day"             |

  The chain rows reuse ADR-023 §4.3's words and its rule for test networks ("Base Sepolia (test
  network)"). The receipt page, the landing and the listings use the same "dated by
  <authority>" words. "Qualified timestamp" in the feature list is an internal name, and
  "qualified" never appears in Levyrail's public text (§3.3). Nor does §1's statement of the
  Art. 41(2) presumption, which stays in this ADR.

- A receipt's page links its period to `/anchors#<period>`.

## 7. Rejected

- **A stamp per receipt.** Cost per stamp times every receipt, and no stronger proof than a stamp
  on the root plus the inclusion path.
- **OpenTimestamps (Bitcoin).** A third public anchor adds little over Base, and it is not an
  eIDAS stamp.
- **A non-qualified fallback authority in production.** If the qualified authority is down, the
  day stays `pending` and retries; a stamp from another authority would read as the same thing to a
  user who does not open DSS.
- **"Fast anchor"** (anchoring a single verification within minutes, named in ADR-032 §3.7 part 7):
  not in the locked feature list (7987562826 point 2); after the debut.
- **Signing the PDF (PAdES).** ADR-034 §8 point 6 chose an unsigned PDF.

## 8. Residual risks

- **Long-term validation.** A token stays checkable after the authority's certificate expires only
  with the validation data of its time (chain and revocation). DSS fetches it from the EU trusted
  lists while they serve it. An archive timestamp over the old token (re-stamping) is the standard
  answer and is not in this version; the runbook dates when the first authority certificate
  expires.
- **No revocation data is kept** (C13 S2). The worker checks the certificate's dates, not its
  revocation, and stores no OCSP response or CRL. DSS checks revocation while the authority's
  data is served; after that, validation depends on the archive timestamp above. Storing the
  revocation data at stamping time is the first step of that later work.
- **The authority sees Levyrail's request rate:** one request a day, no tenant data.
- **A token stored but its day's chain record `unknown`** (or the reverse): each anchor is shown
  with its own state; neither is folded into the other.
- **Cost:** one stamp a day, plus up to 4 retries per series on a bad day; the runbook states the plan's price.
- **A paid token can be lost** (C13 on #2307). If the database fails after a granted, checked
  answer and before its `settle_anchor_timestamp` commits, the worker throws: the token is not
  stored, the next claim settles that attempt `unknown` (`timeout`) and asks afresh. That spends
  one of the series' 5 attempts and one more stamp. Accepted rather than retried in-process,
  because a retry cannot tell a first settle that committed from one that did not; the loss is
  rare and bounded by the series.
- **Answers the worker cannot keep or read.** The runbook names each, because they look like an
  authority fault:
  - a `genTime` with 7 to 9 fraction digits is valid RFC 3161 but past the column's microseconds:
    `rejected` `malformed_token` with the line `anchor_tsa_gen_time_precision`, every attempt, so
    such an authority uses up each day's series;
  - a wrong `LEVYRAIL_TSA_AUTH` gives a 401 or 403 whose body is no `TimeStampResp`:
    `rejected` `malformed_token`, with `anchor_timestamp_http status=…`;
  - a wrong or refused `LEVYRAIL_TSA_URL` host or address sends nothing: `unknown` `network`, with
    `anchor_timestamp_network error=…`.

## 9. Tests (written first)

- **DB (C1, real PostgreSQL):** an attempt is recorded before the call and its number is returned;
  a second `stamped` row for a batch is refused; a settled row cannot be changed; `gen_time` before
  the second of `built_at` is refused, and one whose sub-second part is zero in the same second passes
  (including a token written `…:00.000Z`), while one with a non-zero sub-second part before
  `built_at` is refused; a token over 16 KiB is refused; the 6th attempt of a series is refused and
  the 5th failure writes `failed` and the job ends;
  an open last attempt refuses the next and names it; an unsettled attempt counts toward 5; a
  different job settles only `unknown` (`timeout`) and only after 60 seconds, while the recording
  job settles any outcome; a non-finite `gen_time` is refused; a refused `stamped` settle leaves the
  attempt open; `levyrail_worker` has no `SELECT` on either table; `enqueue_anchor_timestamp`
  commits with the batch, or neither does; an `ops` event is `pending` only; the manual series starts again; state, event
  and next job commit together; `levyrail_app` has no `SELECT` on `receipt_anchor_timestamps` and reads it only through the two
  functions; `levyrail_app` and `levyrail_worker` get `permission denied` on
  `record_anchor_timestamp_manual`; no row holds a person's id; the public
  function returns no tenant data. The anchor tables' two-tenant test is unchanged (no tenant rows
  here).
- **Worker (C1, a fake authority from recorded and derived DER):** a granted token is stored; each
  check of §3.3 is red with its reason (`grantedWithMods` accepted; `rejection`, a wrong imprint, a
  wrong nonce, a wrong policy, a `genTime` 11 minutes off, a token without the critical
  `timeStamping` EKU, a signature by another key, a chain to an unlisted anchor, and for C13 B2: no
  signed attributes, a `message-digest` of another `TSTInfo`, a SHA-1 digest, no
  `signingCertificateV2`, an `ESSCertIDv2` naming another certificate); a `tsa` with control or
  non-ASCII characters is stored escaped; a timeout is
  `unknown` and the next attempt uses a new nonce; a redirect and a body over 64 KiB are refused;
  `LEVYRAIL_TSA_URL` unset enqueues nothing and logs `anchor_tsa_off`; a job already queued and
  claimed while the URL is unset records no attempt, makes no call and is deferred; no URL or credential appears
  in any row, event or log line.
- **Base send (C1):** the data is the 44-byte record followed by the Schema 2 suffix with the
  configured code; unset, the data is the record alone.
- **Verifiers (C3, shared vectors):** the four suffix cases of §5 (`wrong_data` for the bad ones);
  a token whose DER does not hash to `token_sha256`, whose imprint is another root, or whose
  `genTime` differs from `gen_time`, is `mismatch`; the re-signed token of §3.4 is
  `matches_receipt`.
- **Page (C8):** each state of §6.2 shows its fixed words; a test network is named as one; the
  page's text never contains "qualified".
- **Routes (C2):** the list and day routes on two days; a day with no batch is `404`; `.tst` is
  `404` before stamping; `2026-12-24.tst.root` and other path shapes are `404`; nothing
  tenant-scoped is returned.
- **DSS (CI job of ADR-034 §6 item 18):** a `.root` and `.tst` pair from a test authority
  validates as a valid timestamp (never "qualified").

## 10. Plan (rule 11; each PR stands alone; C13 gates, C9 for public text)

| PR  | Owner | What                                                                                                                                                |
| --- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | C3    | Contract: `timestamp` on `anchors[]`, the public anchor routes (OpenAPI `planned`)                                                                  |
| 2   | C1    | Migration and functions of §4, with tests (in two parts: the tables, attempt and settle; then the manual series, the enqueue and the worker's read) |
| 3   | C1    | Worker: the `anchor_timestamp` job with the checks of §3.3, against a fake authority                                                                |
| 4   | C1    | Worker: the Builder Code suffix on the Base send (§5)                                                                                               |
| 5   | C3    | Verifier libraries: §3.4 and §5 checks, shared vectors                                                                                              |
| 6   | C2    | The public routes, `render.yaml` (`LEVYRAIL_TSA_*`, `LEVYRAIL_BASE_BUILDER_CODE`), the runbook                                                      |
| 7   | C8    | The `/anchors` page and the receipt link                                                                                                            |
| 8   | C1    | ADR-034's `.tst` and `.root` files in the pack, once 2–3 are on main                                                                                |

- **The anchor does not wait for the timestamp** (7989291432 point 1). By the 28/12 deploy: the
  Base anchor as it is (ADR-023, Solana off), PR 1, and PR 5's suffix rule. PR 4 goes live only
  after PR 5's suffix rule is on main (§5). PRs 2, 3, 6 to 8 follow as early as possible, at the
  latest by 29/12 (levyrail-ops #4 8012025827, 8012171009); the timestamp runs in production once
  the maintainer's account exists.
- **Go-live, without staging** (there is one live environment; the same shape as ADR-023a §7 item 4):
  1. **Before production:** tokens from the chosen authority's free test service are recorded as
     fixed test vectors. They are public test data with no secret. PR 3's checks of §3.3 must accept
     them, and, with one byte changed, refuse them with the right reason. So a real token of that
     authority has passed §3.3 before the account exists.
  2. **The first production stamp is the test.** Within the hour of its `stamped`, C13 checks the
     token: its imprint against the day's root, its chain to `LEVYRAIL_TSA_TRUST`, `gen_time`, and
     the EU DSS validator. A refused or broken token can only end `rejected` or `failed` (§3.3), and
     the page then says so (§6.2), so a wrong stamp is never shown as valid.
  3. **Go or no-go** on a stamp for each day since the start (8012025827). Until the go, the public
     text says "Next: an EU time stamp (eIDAS)"; with a no-go it stays so, and
     `LEVYRAIL_TSA_URL` is unset on the worker until the cause is fixed.

## 11. Maintainer decisions (7989291432 point 1)

1. **The authority:** a qualified time-stamping service on the EU trusted list, chosen by price and
   the availability of a test endpoint; C13 reviews the choice (its trust-list entry, its test
   endpoint, and whether its tokens carry `signingCertificateV2`). The maintainer opens the account
   in early January; its URL, credential and trust anchor go to Render by the maintainer (C2's
   runbook).
2. **The page's path:** `/anchors`.
3. **One Builder Code for every Levyrail transaction:** the anchor send uses the same code as
   ADR-019a §4. C2 posted the registration steps (7989370250).
