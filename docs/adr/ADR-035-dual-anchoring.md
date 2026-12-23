# ADR-035 — Dual anchoring: a qualified RFC 3161 timestamp on the day's root, and the public roots page

- Status: **Proposed** (must-have 4 before Product Hunt, levyrail-ops #4 7886360251; owner C1 by
  7987562826 point 4)
- Date: 2026-12-23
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
  - ADR-023 §6: one more global table and one more job kind in the anchor queue (§4);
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
  attempt is a new request with a new nonce. At most 5 attempts per batch, spaced 5, 15, 60 and 240
  minutes; after the fifth the batch's stamp is `failed` with an alert, and an operator may start
  one more series by hand (`record_anchor_timestamp_manual`, §4).

### 3.3 Checking the answer before it is stored (rule 6)

The worker stores a token only when all of these hold; otherwise the attempt ends `rejected` with
a closed reason and no token is stored:

1. `PKIStatusInfo.status` is `granted` (0) or `grantedWithMods` (1); anything else is
   `tsa_refused` with the status code (the text is not stored).
2. The token is a CMS `SignedData` with exactly one `SignerInfo`, content type `id-ct-TSTInfo`.
3. `TSTInfo.messageImprint` equals the request's (algorithm and hash): else `imprint_mismatch`.
4. `TSTInfo.nonce` equals the request's: else `nonce_mismatch`.
5. `TSTInfo.policy` equals `LEVYRAIL_TSA_POLICY_OID` when that is set: else `policy_mismatch`.
6. `genTime` is within 10 minutes of the worker's clock at receipt, and not before the batch's
   `built_at`: else `time_out_of_range`.
7. The signature verifies with the signer certificate carried in the token, whose extended key
   usage is exactly `id-kp-timeStamping`, marked critical (RFC 3161 §2.3): else `bad_signature`.
8. That certificate chains to one of the trust anchors in `LEVYRAIL_TSA_TRUST` (PEM, public data;
   the authority's published root or issuing CA) and is valid at `genTime`: else `untrusted_tsa`.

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
- `tsa` is the signer certificate's subject as an RFC 4514 string, at most 256 characters.
- `token_sha256` is the SHA-256 of the stored token's DER, so a reader can match it to the token
  served by §6.1 or found in a pack.
- Like the rest of `anchors[]`, it is outside the receipt's signature (ADR-023 §4.1). The verifier
  libraries check, when given the token: its DER hashes to `token_sha256`, its
  `messageImprint` is `SHA-256(root)`, and its `genTime` equals `gen_time`. They do **not** check
  the CMS signature or the authority's chain; that is DSS's job, and the README says so. A
  library result never says "qualified".
- A receipt with `anchors: []` has no timestamp either.

## 4. Database (C1)

**`receipt_anchor_timestamps`**, global like `receipt_anchor_batches` (ADR-023 §6): no `org_id`,
hashes and the authority's public token only. RLS on, a `USING (true)` `SELECT` policy for
`levyrail_worker` only, no write policy; writes by owner functions only. The API reads it only
through the receipt function and `public_anchor_periods` (§6.1).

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
| `gen_time`, `tsa` | from the checked token                                                  |
| `made_by`         | `worker`, or the person for a manual series                             |

- Append-only, except that `outcome`, `reason`, `token`, `token_sha256`, `gen_time` and `tsa` are
  set once, together, from `null` (a `BEFORE UPDATE` trigger as on `receipt_anchor_attempts`).
- At most one `stamped` row per batch (a partial unique index); later attempts are refused once one
  is stamped.
- **Functions** (owner, `EXECUTE` to `levyrail_worker`, the claim checked as in ADR-018a §2.4):
  - `record_anchor_timestamp_attempt(job, claim, nonce)` → the attempt number; refuses when the
    batch already has a `stamped` row or has 5 settled attempts in the current series;
  - `settle_anchor_timestamp(job, claim, attempt, outcome, reason, token, gen_time, tsa)`: checks
    in SQL what it can without parsing CMS: the outcome and reason are of the closed sets; a
    `stamped` row has a token of at most 16 KiB and its `token_sha256` is computed here;
    `gen_time` is not before the batch's `built_at`. It writes the state event and, for
    `unknown` or `rejected` under 5 attempts, the next job, in the same transaction (rule 3);
  - `record_anchor_timestamp_manual(batch, person)`: an ops function that starts a new series of
    5 after `failed`, with its event.
- **Jobs:** a new kind `anchor_timestamp` in the anchor queue (ADR-023 §6, one queued per key, the
  key being the batch). `record_anchor_batch` enqueues it in the same transaction as the chain
  sends, when `LEVYRAIL_TSA_URL` is set; with it unset the worker logs `anchor_tsa_off` at start
  and no job is enqueued (the receipt then shows no `timestamp` key at all, not `pending`).
- **Erasure:** nothing to do. The row holds no tenant data, as the batch row (ADR-023 §6).
- **The receipt function** that builds `anchors[]` reads the batch's `stamped` row, or the latest
  state, to fill §3.4.

## 5. The Base anchor transaction carries Levyrail's Builder Code

- **The data becomes** `LRA1 record (44 bytes, unchanged, ADR-023 §5.1) ‖ ERC-8021 suffix`. The
  suffix is Schema 2 as ADR-019a §4, with Levyrail as the app (`a`) and no other code. The code is
  public and comes from `LEVYRAIL_BASE_BUILDER_CODE` (worker configuration, never a request or a
  tenant); unset, no suffix is added and anchoring works as today.
- **The record's tag stays `LRA1`**, because its 44 bytes do not change. What changes is what may
  follow them. The verifier rule (amends ADR-023 §4.2 and §5.1):
  - the first 44 bytes are the record, read exactly as now;
  - the rest is empty, or exactly one well-formed ERC-8021 suffix that ends the data;
  - anything else after the record is `record_mismatch`, as today.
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
- **`GET /public/anchors/{period}.tst`**: the stored token's DER, `404` until stamped. RFC 3161
  registers a media type only for the whole response (`application/timestamp-reply`), so the token
  alone is served as `application/octet-stream` with `Content-Disposition: attachment;
filename="<period>.tst"`.
- **`GET /public/anchors/{period}.root`**: the 32 raw bytes, so a person can give DSS the same two
  files as in a pack.
- The API reads these through one `SECURITY DEFINER` function, `public_anchor_periods(before,
limit)`, granted to `levyrail_api`, because `receipt_anchor_events` has no API grant (ADR-023
  §6).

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
  | `timestamp.status` `failed`               | "Dating failed; retried by hand"        |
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
- **The authority sees Levyrail's request rate:** one request a day, no tenant data.
- **A token stored but its day's chain record `unknown`** (or the reverse): each anchor is shown
  with its own state; neither is folded into the other.
- **Cost:** one stamp a day, plus up to 4 retries on a bad day; the runbook states the plan's price.

## 9. Tests (written first)

- **DB (C1, real PostgreSQL):** an attempt is recorded before the call and its number is returned;
  a second `stamped` row for a batch is refused; a settled row cannot be changed; `gen_time` before
  `built_at` is refused; a token over 16 KiB is refused; the 6th attempt of a series is refused and
  the 5th failure writes `failed` with no next job; the manual series starts again; state, event
  and next job commit together; `levyrail_api` has no grant on the table and reads it only through the two functions; the public
  function returns no tenant data. The anchor tables' two-tenant test is unchanged (no tenant rows
  here).
- **Worker (C1, a fake authority from recorded and derived DER):** a granted token is stored; each
  check of §3.3 is red with its reason (`grantedWithMods` accepted; `rejection`, a wrong imprint, a
  wrong nonce, a wrong policy, a `genTime` 11 minutes off, a token without the critical
  `timeStamping` EKU, a signature by another key, a chain to an unlisted anchor); a timeout is
  `unknown` and the next attempt uses a new nonce; a redirect and a body over 64 KiB are refused;
  `LEVYRAIL_TSA_URL` unset enqueues nothing and logs `anchor_tsa_off`; no URL or credential appears
  in any row, event or log line.
- **Base send (C1):** the data is the 44-byte record followed by the Schema 2 suffix with the
  configured code; unset, the data is the record alone.
- **Verifiers (C3, shared vectors):** the four suffix cases of §5; a token whose DER does not hash
  to `token_sha256`, whose imprint is another root, or whose `genTime` differs from `gen_time`, is
  refused.
- **Page (C8):** each state of §6.2 shows its fixed words; a test network is named as one; the
  page's text never contains "qualified".
- **Routes (C2):** the list and day routes on two days; a day with no batch is `404`; `.tst` is
  `404` before stamping; nothing tenant-scoped is returned.
- **DSS (CI job of ADR-034 §6 item 18):** a `.root` and `.tst` pair from a test authority
  validates as a valid timestamp (never "qualified").

## 10. Plan (rule 11; each PR stands alone; C13 gates, C9 for public text)

| PR  | Owner | What                                                                                           |
| --- | ----- | ---------------------------------------------------------------------------------------------- |
| 1   | C3    | Contract: `timestamp` on `anchors[]`, the public anchor routes (OpenAPI `planned`)             |
| 2   | C1    | Migration and functions of §4, with tests                                                      |
| 3   | C1    | Worker: the `anchor_timestamp` job with the checks of §3.3, against a fake authority           |
| 4   | C1    | Worker: the Builder Code suffix on the Base send (§5)                                          |
| 5   | C3    | Verifier libraries: §3.4 and §5 checks, shared vectors                                         |
| 6   | C2    | The public routes, `render.yaml` (`LEVYRAIL_TSA_*`, `LEVYRAIL_BASE_BUILDER_CODE`), the runbook |
| 7   | C8    | The `/anchors` page and the receipt link                                                       |
| 8   | C1    | ADR-034's `.tst` and `.root` files in the pack, once 2–3 are on main                           |

- Target: PRs 1–4 and 6 by the 28/12 deploy; the rest by 12/1 (7987562826).
- **Go-live:** the timestamp runs on staging against the authority's test service first; production
  only with the maintainer's account and a week of staging stamps without a `rejected`.

## 11. Needs maintainer decision

1. **Which authority.** A qualified time-stamping service on the EU trusted list with an HTTP RFC
   3161 endpoint, a test endpoint for staging, and a per-stamp or monthly price. The maintainer
   opens the account; its URL, credential and trust anchor go to Render by the maintainer (C2's
   runbook). Proposed: choose by price and the availability of a test endpoint; C13 reviews the
   choice.
2. **The page's path:** `/anchors` (proposed) or `/roots`.
3. **Builder Code on the anchor send:** the code is the one already registered for Levyrail
   (ADR-019a §4); confirm it is the same code, not a second one.
