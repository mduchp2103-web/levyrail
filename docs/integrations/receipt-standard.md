# Levyrail receipt standard: signed receipts and anchoring

- Status: **specified, not live.** Neither signing nor anchoring runs on production yet. Read every
  "Levyrail does" below as "Levyrail will do, as specified", until the table in §9 marks that part
  live. The verifier libraries named here are written and not published.
- Sources: ADR-018 (the signed payload and the verifier), ADR-018a (keys and signatures), ADR-020
  §2.7 and §3.6 (`v2`), ADR-032 §3.6 (the verification receipt), ADR-023 (anchoring). When this
  document and an ADR disagree, the ADR wins and this document is fixed.
- Audience: anyone who wants to check a Levyrail receipt without Levyrail's help, or to write a
  verifier in another language.
- Licence: the verifier libraries will be open source under Apache-2.0 (`LICENSING.md`); this
  document describes formats anyone may implement.

## 1. What a receipt proves, and what it does not

A Levyrail receipt records one action of an AI agent: what was approved, whether it ran, and what an
independent read found afterwards. A **signed** receipt also shows that Levyrail recorded exactly
these fields: any later change breaks the signature. An **anchored** receipt also shows that the
signature existed no later than the time of a block on a public chain.

It does **not** prove:

- that what Levyrail recorded is true, only that Levyrail recorded it;
- that the action happened at a given time: only that the signed receipt existed by the anchoring
  block's time;
- that no receipt was left out of a day's batch;
- anything for a receipt that is not signed or not anchored yet;
- anything if the reader trusts the wrong anchor address;
- anything legal, tax or compliance related.

"Signed" never means "verified". A signed receipt may show `FAILED`, `UNKNOWN` or `NOT_CHECKED`;
only a `verification.status` of `VERIFIED` means an independent read confirmed the result.

Two more things a reader should know: the `tree_size` written on chain reveals the day's number of
signatures, across all customers, only rounded up to a power of two (at least 16); and after an
org's data is erased, Levyrail can no longer rebuild that org's leaves, though a copy of a receipt
that holds its salt still verifies.

## 2. The signed payload

### 2.1 `levyrail.signed_receipt.v1`

A JSON object with exactly these top-level keys. A v1 verifier refuses any other key.

| Key                     | Value                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iss`                   | The issuer: the API's public origin, e.g. `https://api.levyrail.com`, no path, no trailing slash                                                                  |
| `schema`                | `levyrail.signed_receipt.v1`                                                                                                                                      |
| `action_id`             | The action's id, a lower-case UUID                                                                                                                                |
| `receipt_version`       | An integer ≥ 1; the only number in the payload                                                                                                                    |
| `type`                  | The action type, a short ASCII label (e.g. `wordpress.publish_post`)                                                                                              |
| `snapshot`              | `{ "hash" }`: 64 lower-case hex, the hash of the approved snapshot                                                                                                |
| `target`                | `{ "host" }`: a lower-case public host name, only when the public-host rule allows (an IDN as its A-label); otherwise the key is **absent**, never `{}` or `null` |
| `execution`             | `{ "status", "closed_at" }`: `SUCCEEDED`, `FAILED` or `UNKNOWN`; `closed_at` is `null` while `UNKNOWN`                                                            |
| `verification`          | `{ "status", "evidence_level", "checks" }`: `status` is `VERIFIED`, `FAILED`, `UNKNOWN` or `NOT_CHECKED`; `evidence_level` or `null`                              |
| `verification.checks[]` | `{ "check", "result", "checked_at" }`: `check` matches `^[a-z][a-z0-9_]{0,63}$`; `result` is `pass`, `fail` or `unknown`                                          |

- **Times** are RFC 3339 in UTC with exactly three fractional digits and `Z`
  (`2026-12-16T14:00:00.000Z`).
- **`checks[]` order:** sorted byte-wise by `checked_at`, then `check`, then `result`.
- **Never in it:** tenant, user, agent, key, site or wallet ids; names or e-mail addresses; the
  content of the action; URLs with a path; cost or budget; free text. No signing time is in it.
- **All ASCII.** Every value is a string, `null` or the one integer.

### 2.2 `levyrail.signed_receipt.v2`

v1 plus one key, `undoes`: the lower-case UUID of the action this one reverses. Only the receipt
of an undo is v2; every other receipt stays v1, byte for byte. A verifier accepts both, each with
exactly its own keys: a v1 payload holding `undoes`, or a v2 payload without it, is `malformed`.

### 2.3 Canonical bytes

The signed bytes are the JCS (RFC 8785) of the object, in UTF-8, at most 16 KiB. A verifier
re-canonicalizes the payload it decoded and requires byte equality: valid JSON with the same
content in another form is `malformed`, even with a good signature.

## 3. The signature (JWS)

- **Compact JWS** (RFC 7515), not detached: `header.payload.signature`, base64url without padding,
  canonical (no non-zero trailing bits).
- **The protected header** is exactly the JCS of
  `{"alg":"EdDSA","kid":"<kid>","typ":"levyrail-receipt+jws"}` (Ed25519, RFC 8037). No other member:
  `jku`, `x5u`, `jwk`, `crit` or `b64` make it `malformed`. A verifier never fetches a key from a URL
  a JWS names.
- **`kid`** is `lr-<yyyymm>-<h>`: the month the key was generated (UTC) and the first 8 hex
  characters of SHA-256 of the raw 32-byte public key.
- **Ed25519** is verified strictly (RFC 8032: `S` < `L`; a non-canonical `R` or key encoding is
  refused).

### 3.1 Where a receipt carries it

`signatures: [{ "receipt_version", "kid", "jws", "signed_at" }]`, on the private receipt and, for
an action whose receipt is public, on the public receipt. `receipt_version`, `kid` and `signed_at`
beside the JWS are **labels, not signed**: a verifier trusts only what is inside the JWS and refuses
an entry whose labels differ from it. `signed_at` is when Levyrail recorded the signature. `[]`
means "not signed", never "invalid". Beside it, `unsigned_reason` says whether the receipt's
**current content** is signed: `null` when it is, otherwise why not (`not_signed_yet`,
`held_for_review`, `before_signing_started`, `sandbox`; an open set). A non-empty `signatures` with a
reason set means an older version is signed and the content shown is not.

## 4. Public keys

`GET <issuer>/.well-known/levyrail-receipt-keys.json`, no credential. A JWKS (RFC 7517) with
Levyrail members:

```json
{
  "issuer": "https://api.levyrail.com",
  "keys": [
    {
      "kty": "OKP",
      "crv": "Ed25519",
      "alg": "EdDSA",
      "use": "sig",
      "kid": "lr-202612-1a2b3c4d",
      "x": "<base64url, 32 bytes>",
      "status": "active",
      "created_at": "…",
      "activated_at": "…",
      "retired_at": null,
      "revoked_at": null,
      "untrusted_from": null
    }
  ]
}
```

- `status` is `revoked` if `revoked_at` is set, else `retired` if `retired_at` is set, else
  `active`. An `active` key may have an `activated_at` in the future, so a cached JWKS knows it
  before its first signature. Every revoked key also carries `untrusted_from` (§6.4). No private
  member (`d`) is ever listed.
- Retired and revoked keys stay listed permanently. Only a JWK with `kty` `OKP`, `crv` `Ed25519`,
  `alg` `EdDSA` and a 32-byte `x` is used; any other is treated as absent, and so is one that lists
  a private member `d`, a `use` other than `sig`, or `key_ops` other than exactly `["verify"]`. A `status` a
  verifier does not know counts as `revoked`.
- A listed key counts from its `activated_at`: until then a verifier treats it as absent
  (`unknown_kid`), by its own clock with five minutes allowed, never by a time in the payload, which
  the signer chooses. Levyrail signs nothing with a key that is only announced. A revoked key gives
  `key_revoked`, also one revoked before its time. A saved copy of the JWKS needs no update once the
  time has passed. A key whose `activated_at` is not an RFC 3339 time is absent. A key with no
  `activated_at` is taken as given; every key Levyrail serves names one.
- Staging and production never share a key: each key belongs to one issuer.

## 5. Verifying one JWS

Inputs: the JWS, a JWKS the reader chose (a saved copy works off-line), and **`expectedIssuer`**,
which is required. (Levyrail's own libraries default it to the production origin; a verifier
written elsewhere must make the caller state it.) In this order:

1. Parse the compact form: exactly three parts, canonical base64url, the header exactly as §3.
2. Find the `kid` in the JWKS (§4 rules).
3. Verify the Ed25519 signature over the received bytes.
4. Parse the payload: UTF-8 JSON, no duplicate key, a known `schema`, the keys of §2.
5. Re-canonicalize and require byte equality (§2.3).
6. Require the payload's `iss` and the JWKS's `issuer` to equal `expectedIssuer`.
7. Apply the key's status.

| Result              | Meaning                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `valid`             | The signature checks out with an active key                                                                                                     |
| `valid_key_retired` | Valid; the key has since been retired. Off-line, a verifier cannot check that the signing came before the retirement: no signing time is signed |
| `key_revoked`       | The key was revoked: no longer trusted, whatever the receipt's date (see §6.4)                                                                  |
| `unknown_kid`       | No usable key with that `kid`                                                                                                                   |
| `invalid_signature` | The signature does not match                                                                                                                    |
| `malformed`         | Anything else wrong with the form                                                                                                               |
| `wrong_issuer`      | The issuer is not the one the reader expected                                                                                                   |

The payload is returned only for `valid` and `valid_key_retired`. For the other results a
diagnostic `untrusted_payload` may be returned, which must never be shown as signed. `unsigned` and
`payload_mismatch` (below) are receipt-level results, not results of one JWS.

### 5.1 A whole receipt

1. `signatures: []` is `unsigned`, never invalid.
2. Each entry is verified; labels that differ from the JWS, or an `action_id` that differs from
   the receipt's, are `malformed`.
3. Entries are grouped by the payload's `receipt_version`; the newest version decides, and within it
   the best result wins: `valid` > `valid_key_retired` > `key_revoked_anchored_before` (§6.4) >
   `key_revoked` > `unknown_kid` > `invalid_signature` = `malformed` = `wrong_issuer`. All valid
   entries of one version must carry byte-identical payloads.
4. A `valid`, `valid_key_retired` or `key_revoked_anchored_before` verdict is compared with the
   receipt shown, in one of two ways. Any other verdict stays as it is.

   **`unsigned_reason` is `null` or absent:** the full compare; any differing field is
   `payload_mismatch`:
   - times are compared as instants at millisecond precision, never as strings;
   - `action_id`, `type`, `snapshot.hash`, `target.host` and `undoes` on both shapes (both absent
     is equal; a receipt's `undoes: null` counts as absent, and `undoes` is in a v2 payload only).
     A host shown on a receipt whose signed payload has no `target`, and whose type is not
     `cms.publish_post`, is not signed and is not compared (ADR-018a §2.5): do not read it as
     signed;
   - the private receipt: the execution and verification statuses, `closed_at`, `evidence_level`,
     `receipt_version` when shown, and its verification results as an **exact set** of checks
     (one more or one less is a mismatch);
   - the public receipt: the fields it shows, and each passing check it shows must be in the
     payload (the payload may hold more, since the public receipt shows passing checks only). It
     shows at least one check. A page that shows `provider` or `verification.evidence_level` (a
     connector receipt), or whose signed `verification.status` is not `VERIFIED`, must also show
     `verification.status`, and a shown `evidence_level` is always compared (ADR-018 §6, F4-13,
     R6PY-1).

   **`unsigned_reason` is any other value** (an unknown one too): the content shown is newer than
   what is signed. Only `action_id`, `type`, `snapshot.hash`, `target.host` (with the generic exception above) and `undoes` are compared, and
   the execution status and `closed_at` when the signed status is `SUCCEEDED` or `FAILED`. A
   difference is `payload_mismatch`; otherwise the verdict is `older_version_signed`, with the
   signed version's number, its verdict and its payload. It never reads as "signed": what is
   shown is not covered by that signature, and off-line an edited copy with a reason set cannot be
   told from an honest newer version.

   **`host_private`** (public receipt only, ADR-037 §4) always comes with `signatures: []` and no
   `anchors`, so step 4 never runs for it: the receipt is signed, but the page does not show the
   signature because its signed `target.host` is the owner's own address. A verifier answers
   `unsigned`, never `older_version_signed`.

   An older version signed only by a revoked key stays `key_revoked`. Removing newer entries from a
   copied receipt cannot be detected off-line, so a verdict always names the version it checked.

### 5.2 A verification receipt

A verification (Verify only, ADR-032) has its own signed kind. Levyrail checked a change that
something else made; it did not authorise or run it. A page that shows one says: "Checked by
Levyrail. Not run or approved by Levyrail."

- **Header:** `{"alg":"EdDSA","kid":"<kid>","typ":"levyrail-verification+jws"}`, with the same
  signing keys, `kid` form and issuer as §3 and §4.
- **Payload:** `levyrail.verification_receipt.v1`, at most 16 KiB, exactly these 18 keys (ADR-032
  §3.6): `iss`, `schema`, `verification_id`, `type`, `provider`, `object_sha256`, `since`,
  `since_by` (`"caller"`), `expected_sha256`, `verdict` (`VERIFIED`, `MISMATCH`, `NOT_FOUND`,
  `PENDING` or `UNVERIFIABLE`), `code`, `checks`, `matched_by`, `failed`, `external_sha256`,
  `duplicate_of`, `rechecks_of`, `tier`.
  - It is ASCII and has no integer: every value is a string, `null` or the `checks` array, whose
    items are exactly `check`, `result` and `checked_at`, ordered as §2.
  - It holds no policy, approval, execution or cost: Levyrail authorised and ran nothing.
  - `object_sha256` and `external_sha256` are plain SHA-256. They bind the receipt to the object
    and the caller's ids; they do not hide them (a short id can be found by trying ids).
- **The verifier** takes the steps of §5, with these points of its own:
  - the caller names the verification it asked about (`expectedVerificationId` /
    `expected_verification_id`, required). A receipt of another verification is `malformed`,
    checked after the payload's form and before the issuer;
  - a JWS longer than 22036 characters is `malformed` with no `kid`, before its header is read;
  - after the signature is checked, a payload byte above 0x7F is `malformed`;
  - `provider` is `[a-z][a-z0-9_]{0,31}`; `code` and `failed`, when not `null`, are
    `[a-z][a-z0-9_]{0,63}`;
  - two relations only: `code` is `null` exactly for `VERIFIED`, and `matched_by` is never `null`
    for `VERIFIED`. Other relations are the builder's, the only source of this schema.
- **The two kinds never cross.** `verifyReceipt` / `verify_receipt` refuse a verification
  receipt's JWS as `malformed` at the header, and `verifyVerificationReceipt` /
  `verify_verification_receipt` refuse an action receipt's the same way. There is no single call
  for both.
- **Where it is carried** (once signing is live, §9): `GET /v1/verifications/{id}` gives
  `signature`: `null` while the verification is still reading, `"pending"` once it is done and
  until the signer runs (within seconds), then `{ "kid", "jws" }`. A verification is private to
  its org; the owner sees it at `<app>/v/<id>`.
- **Not anchored.** Its leaves enter the daily batch as soon as anchoring (§6) is turned on, which
  stays off until January 2027; no date in the code holds them back. Until then nothing
  public says it is anchored.

### 5.3 A confirmation

A confirmation (ADR-034 §3.3) is a person's statement that they saw a receipt, recorded and signed by
Levyrail. It is not that person's signature, and it verifies nothing about the action.

- **Header:** `{"alg":"EdDSA","kid":"<kid>","typ":"levyrail-confirmation+jws"}`, with the same signing
  keys, `kid` form and issuer as §3 and §4. The other verifiers refuse it as `malformed`.
- **Payload:** `levyrail.confirmation.v1`, exactly these 11 keys: `iss`, `schema`, `confirmation_id`,
  `receipt_kind`, `receipt_id`, `receipt_version`, `receipt_payload_sha256`, `as`, `channel`,
  `withdraws`, `confirmed_at`.
  - Ids are lower-case UUIDs, `receipt_payload_sha256` is 64 lower-case hex digits, and `confirmed_at`
    has the form of every signed time (§2). `withdraws` is `null` or the id of the confirmation this
    row withdraws, never its own.
  - `receipt_version` is an integer of at least 1, written without a fraction. It is `1` when
    `receipt_kind` is `verification`.
- **The verifier** takes the steps of §5, with these points of its own:
  - the caller names the confirmation it asked about (`expectedConfirmationId` /
    `expected_confirmation_id`, required). A JWS of another confirmation is `malformed`, checked after
    the payload's form and before the issuer;
  - a JWS longer than 22036 characters is `malformed` with no `kid`, before its header is read;
  - after the signature is checked, a payload byte above 0x7F is `malformed`;
  - every answer carries `status_not_checked`: a lone JWS cannot show that a later row withdrew it.
- **`as` and `channel` go together** (ADR-034 §9). Any other pair is `malformed`:

  | `as`     | `channel`                 | What happened                                                           |
  | -------- | ------------------------- | ----------------------------------------------------------------------- |
  | `agency` | `session`                 | A person of the agency confirmed in the dashboard                       |
  | `client` | `email_link`              | Through a link sent to the address the agency registered for the client |
  | `client` | `agency_registered_email` | The same, under the name that says so                                   |

  Levyrail does not know who reads that address. Never show either client value as "confirmed by the
  client" alone.

- **Two names for one channel.** Rows written before the change keep `email_link`: their signed bytes
  never change. A verifier whose list has no `agency_registered_email` answers `malformed` for a new
  client confirmation, so Levyrail writes the new name only after both libraries that accept it are
  released. The first release that accepts it is named here when it is published.

## 6. Anchoring

Once a day, Levyrail takes every signature made before the day's cut that is not yet in a batch,
commits them to one Merkle root, and writes that root on Base and on Solana. No customer data goes
on chain. A day with no signature writes nothing.

### 6.1 Leaves and the tree

- **One leaf per signature.** Leaf data is `salt ‖ jws_ascii`: 32 secret random bytes, then the
  compact JWS as ASCII. The salt is served only in that receipt's own anchor entry; without it
  nobody can link a leaf to an action, even by guessing a payload and holding the key. When an org's
  data is erased, its salts are deleted.
- **The tree is RFC 9162 §2.1** (Certificate Transparency 2.0) with SHA-256: leaf hash
  `SHA-256(0x00 ‖ salt ‖ jws_ascii)`, inner node `SHA-256(0x01 ‖ left ‖ right)`, split at the largest
  power of two smaller than the size.
- **Order:** leaves sorted by leaf hash, byte by byte.
- **Padding:** random 32-byte dummy leaves fill the tree up to `tree_size`, the smallest power of two
  that is at least 16 and at least the number of real leaves. A dummy can never equal a real leaf
  (a real leaf's data is longer than 32 bytes).
- **One batch per UTC day** (`period` = `YYYY-MM-DD`), cut at 00:00 UTC and built from 00:15 UTC. A signature that commits
  late joins the next day's batch. At most 2^20 real leaves per batch.

### 6.2 The anchor entry on a receipt

`anchors[]`, one entry per signature that is in a batch, schema `levyrail.receipt_anchor.v1`:

```json
{
  "schema": "levyrail.receipt_anchor.v1",
  "receipt_version": 2,
  "kid": "lr-202612-1a2b3c4d",
  "period": "2026-12-16",
  "tree_size": 64,
  "leaf_index": 17,
  "salt": "<64 lower-case hex>",
  "path": ["<64 lower-case hex>", "…"],
  "root": "<64 lower-case hex>",
  "chains": [
    {
      "chain": "eip155:8453",
      "tx": "0x<64 hex>",
      "status": "anchored",
      "block": "24681012",
      "block_time": "2026-12-17T00:16:04.000Z"
    },
    {
      "chain": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "tx": null,
      "status": "pending",
      "block": null,
      "block_time": null
    }
  ]
}
```

- Nothing here is signed by the receipt key: `path` and `root` are checked by recomputing them,
  `chains[]` by reading the chain.
- `status` is `pending`, `anchored` or `unknown` (held for review). `tx`, `block` and `block_time`
  are `null` unless `anchored`.
- `period` is a label, never a time claim. Only the block's time is one.
- `[]` means "not anchored yet", never an error.
- `anchors[]` follows the order of `signatures[]`; `chains[]` is sorted by `chain`, byte-wise.
- `block` is a decimal string; `tree_size` and `leaf_index` are the only numbers (both below 2^31).
  On Solana, `block_time` is in whole seconds (`.000`).

### 6.3 The record on chain

- **Base (EVM):** a transaction of value 0 from the anchor address to itself, whose `input` is
  exactly 44 bytes: `"LRA1"` (ASCII) ‖ `period` as `uint32` big-endian `YYYYMMDD` ‖ `tree_size`
  `uint32` big-endian ‖ `root` (32 bytes).
- **Solana:** one SPL Memo v2 instruction (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`), the
  only one besides compute-budget instructions, signed by the anchor address as fee payer, with the
  ASCII memo `LRA1:<YYYYMMDD>:<tree_size in decimal, no leading zero>:<root, 64 lower-case hex>`.
- **Networks** are named by CAIP-2: Base `eip155:8453`, Base Sepolia `eip155:84532` (test network),
  Solana `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, Solana devnet
  `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (test network). A test-network anchor is always named as
  one.
- **Anchor addresses** are published at `GET <issuer>/.well-known/levyrail-anchor-addresses.json`:
  per chain, the address and its validity window `from` and `until`. A reader decides to trust
  them; libraries never fetch them on their own.

### 6.4 Verifying an anchor

**Off-line, `verifyAnchorProof(jws, anchor)`:** the schema; `0 ≤ leaf_index < tree_size`; the path
length RFC 9162 gives; the leaf hash from `salt ‖ jws` and the path give `root` (RFC 9162
§2.1.3.2); the entry's `kid` and `receipt_version` equal the JWS's. Results: `included`,
`not_included`, `label_mismatch`, `malformed`. It does **not** check the signature: a caller also
runs §5. An anchor never turns an invalid signature into a valid one.

**On-line, `checkAnchorOnChain(anchor, chainEntry, options)`**, on an RPC URL the reader chooses,
with a required `expectedAnchorAddress` and its window: the transaction exists and is final (Base
`finalized`, Solana `finalized` commitment); it succeeded; it was sent by the expected address
inside its window (the block's time at or after `from` and, when `until` is given, before
`until`); its data is exactly the record of §6.3, which on Base may be followed by exactly one ERC-8021
suffix that ends the data (ADR-035 §5); anything else after the record is `wrong_data`. Results: `anchored` (with the block
time), `not_found`, `not_final`, `wrong_sender`, `wrong_data`, `failed_tx`, `source_error`.

**A revoked key.** A JWS whose key is revoked normally gives `key_revoked`. It gives
`key_revoked_anchored_before` instead only when `checkAnchorOnChain` passed on the reader's own RPC
with the reader's expected address, for an anchor in a block older than the key's
`untrusted_from`. `untrusted_from` is Levyrail's own estimate of the earliest time the key may have
been in other hands; when nobody knows, it is the key's `created_at`, and the result never applies.

- It is never shown as `valid`, and never overrides `invalid_signature`, `malformed` or
  `wrong_issuer`.
- `chains[]` read from the receipt alone never gives it: only the reader's own on-chain check does.
- `untrusted_from` is never later than `revoked_at`. The result says only that the anchor is older
  than Levyrail's own estimate, never when a leak really began.

### 6.5 Checking by hand on a block explorer

No library is needed to check the on-chain part:

1. Compute the leaf hash from the receipt's `salt` and JWS, then fold the `path` (any SHA-256 tool
   and the RFC 9162 rule) and compare with `root`.
2. Open the `tx` on a Base explorer: the sender equals the recipient equals the published anchor
   address; value 0; status success; the input data's first 4 bytes are `4c524131` (`LRA1`), then
   the period and size in hex, then the root.
3. Or open the Solana signature on a Solana explorer: the fee payer is the published address, the
   memo reads `LRA1:<period>:<size>:<root>`, and the transaction succeeded.
4. The block's time on the explorer is the "existed by" time.

## 7. Test vectors

Shared by both libraries:

- `tests/contract/fixtures/signed-receipts/` (on `main`, run by both): the canonical form
  (`canonicalize.json`), the payload check (`payloads.json`), the JWS results of §5 (`jws.json`) and
  the receipt-level cases (`receipts.json`, with `payload_mismatch` and `older_version_signed`), with
  test keys made for the vectors and marked so;
- `tests/contract/fixtures/verification-receipts/` (on `main`, run by both): the JWS results of §5.2
  (`jws.json`), both cross-kind cases included, on the same test keys;
- `tests/contract/fixtures/confirmations/` (on `main`, run by both): the JWS results of §5.3
  (`jws.json`), with both names of the client's channel, on the same test keys;
- `tests/contract/fixtures/receipt-anchors/` (on `main`, run by both): proofs for `included`,
  `not_included`, `label_mismatch` and `malformed` (`anchors.json`), and the receipt verdicts with
  anchors, `key_revoked_anchored_before` included (`verdicts.json`); the transparency-dev Merkle
  reference data is in each library's own anchor test, not in this folder.

A verifier in another language should pass these sets.

## 8. Versions

- A new or changed payload field is a new `schema` (v3, …), never a change to an existing one. A v1
  verifier refuses keys it does not know.
- A new anchor record format is a new tag (`LRA2`).
- This document follows the ADRs; each change to it names the ADR it follows.

## 9. Status of each part

| Part                                                       | Status                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Signed payload v1/v2, JWS, JWKS (ADR-018, 018a, 020)       | Specified; signing not live                                                              |
| `verifyReceipt`, `verifyReceiptSignatures` (TypeScript)    | Written, JWS level and receipt level; not published                                      |
| `verify_receipt`, `verify_receipt_signatures` (Python)     | Written, JWS level and receipt level; not published                                      |
| Verification receipt (ADR-032 §3.6)                        | Specified; signing not live; not anchored while anchoring is off (until January 2027)    |
| `verifyVerificationReceipt`, `verify_verification_receipt` | Written; not published                                                                   |
| Anchoring (ADR-023)                                        | Specified; not live                                                                      |
| Anchor addresses document                                  | Specified; no address published                                                          |
| Test vectors                                               | JWS level for both kinds, receipt level and anchor proofs for action receipts, on `main` |

This table is updated in the same PR that makes a part live. Public pages say "signed" or "anchored"
only once that part runs on production.
