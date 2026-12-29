# ADR-023 — Anchoring signed receipts on Base and Solana

- Status: **Proposed** (debut blocker, founder 7685784813 point 1; ADR due Tue 15/12)
- Date: 2026-12-14
- Ticket: receipt anchoring (#278 7685784813) · hard rules 2, 3, 5, 6, 10 and 16
- Builds on: ADR-018 (the signed receipt and its JWS), ADR-018a (signatures and their storage),
  ADR-019 §2.4–§2.7 and ADR-019a (finality, two independent sources, the read port `chain_read`)
- Amends:
  - ADR-018 §6 and §7: one more verifier result, `key_revoked_anchored_before`, with its place in
    the order of results and its text (§4.3);
  - ADR-018 §5 (the JWKS) and ADR-018a §2.3 and §2.7 (`receipt_signing_keys`,
    `revoke_receipt_signing_key`): a revoked key gains `untrusted_from` (§4.3, §6);
  - ADR-019 §2.7: `chain_read` may send three more read methods (§5.3);
  - spec §6.6 and the private receipt: a new field `anchors[]` beside `signatures[]` (§4).
    Rule 8: this changes what both receipts say, so the spec PR lists it.
- Does not change: the signed payload. `levyrail.signed_receipt.v1` and v2 (ADR-020) stay
  byte for byte as they are. An anchor is made after a signature exists, so the anchor can never
  be part of what was signed.
- Owners of the code that follows:
  - C3: the spec, the contract, the Merkle code, both verifier libraries, the shared vectors, and
    the chain adapters (as for ADR-019);
  - C1: the tables, the functions and the worker's jobs (§6);
  - C2: the anchor wallets' runbook, `render.yaml` and the `.well-known` route (§5.4);
  - C8: the receipt UI.

## 1. Context

A signed receipt (ADR-018) proves that Levyrail recorded it. It does not prove **when**, because no
signing time is signed (ADR-018 §2). Two gaps follow from that:

- Levyrail, holding its own key, could make a receipt today and claim it was made last month.
- After a key is revoked, a reader cannot tell a receipt signed before the compromise from one
  forged after it (ADR-018 §6 `key_revoked`: "no longer trusted, whatever its date").

The founder wants each day's receipts committed to public chains before the debut, as the core of
the grant applications (7685784813). The method:

1. Each day, build a Merkle root over that day's signatures.
2. Write the root in one transaction on Base and one on Solana.
3. Put no customer data on chain, only the root.
4. Give each receipt a proof that an open library can check without Levyrail.

## 2. Decision: what is anchored

### 2.1 Leaves

- **One leaf per stored signature.** A leaf is one row of `receipt_signatures`, that is one
  `(action_id, receipt_version, kid)`. A receipt re-signed after a revocation (ADR-018a §2.7)
  gets a new leaf in the batch of the day it was re-signed. Its earlier leaf stays.
- **The leaf's data is a secret salt followed by the compact JWS:** `salt ‖ jws_ascii`.
  - `jws_ascii` is the JWS exactly as the API serves it (ADR-018 §4): the ASCII bytes of
    `header.payload.signature`. The API rebuilds it from `kid`, `payload` and `signature`, and the
    header is fixed by the `kid`, so the bytes are the same every time.
  - `salt` is 32 bytes from a CSPRNG, made once per signature when its leaf is built. It is
    stored in `receipt_anchor_leaves` (tenant RLS, §6) and served only inside that receipt's own
    anchor entry (§4.1).
- **Why the salt.** Ed25519 is deterministic. Without a salt, whoever holds the receipt key could
  rebuild the JWS of a guessed low-entropy payload and compare its leaf with the sibling hashes in
  published paths. That is Levyrail itself after an erasure, or anyone after a key leak. With the
  salt, a leaf is a hash over 32 secret random bytes, and nobody can match it by guessing,
  key or no key.
- **Erasure deletes the salt** (crypto-shredding, §6). A copy of the receipt the holder kept,
  salt included, still verifies. Levyrail can no longer rebuild that leaf or prove it (§8).
- **A reader who holds the receipt can compute the leaf**: the JWS and the salt are both in it.
- **A second source (amended 24/12/2026, ADR-032 §3.6).** A leaf is either a `receipt_signatures`
  row or a `verification_signatures` row. A verification's leaf is exactly the form above,
  `SHA-256(0x00 ‖ salt ‖ jws_ascii)`, with no extra byte, and receipt leaves and their proofs are
  unchanged. Its salt is a fresh 32-byte CSPRNG value per signature, kept in the verification's own
  leaf row and never in the batch row. The two kinds cannot collide: the JWS signs `schema` and its
  header's `typ` differs. Verification leaves enter the daily batch as soon as anchoring is turned
  on (coordinator 8036305930): no date in the code holds them back, so "from January 2027" holds
  only because anchoring stays off until then. Until anchoring is on, a verification receipt is signed
  but not anchored, and nothing public says otherwise.
- **A third source (amended 25/12/2026, ADR-034 §3.3).** A leaf can also be a
  `confirmation_signatures` row, in exactly the verification leaf's form,
  `SHA-256(0x00 ‖ salt ‖ jws_ascii)`. Its salt is a fresh 32-byte CSPRNG value per signature, kept
  in its own leaf table under RLS and removed by the org's erasure. The three kinds cannot collide:
  each JWS signs its `schema`, and each header's `typ` differs. An evidence pack's `manifest.jws` is
  never a leaf (ADR-034 §4.2). Confirmation leaves enter the daily batch with the verification
  leaves; until then a confirmation is signed but not anchored, and nothing public says otherwise.

### 2.2 The tree

- **RFC 9162 §2.1, unchanged** (the Merkle Tree Hash of Certificate Transparency 2.0), with
  SHA-256:
  - leaf hash: `SHA-256(0x00 ‖ salt ‖ jws_ascii)`, that is RFC 9162's leaf hash over the leaf
    data `salt ‖ jws_ascii`;
  - inner node: `SHA-256(0x01 ‖ left ‖ right)`;
  - a tree of `n` leaves splits at the largest power of two smaller than `n`, so no leaf is
    duplicated and no odd-node rule is needed.

  The `0x00`/`0x01` prefixes keep a leaf from being read as a node (second-preimage).

- **Using the RFC as it stands means** its inclusion-proof algorithms (§2.1.3) and the public test
  data of Certificate Transparency apply as they are. No home-made tree.
- **Leaf order:** ascending by leaf hash, compared byte by byte. The order then depends on no
  database id or clock. Two leaves cannot be equal, because each JWS is unique by
  `(action_id, receipt_version, kid)` and each salt is fresh.
- **Padding.** The real leaves are padded with dummy leaves up to `tree_size`, the smallest power of
  two that is at least 16 and at least the number of real leaves.
  - A dummy leaf's data is 32 random bytes from a CSPRNG, made fresh for each batch. It can never be
    a real leaf's data, which is 32 bytes of salt followed by a non-empty JWS, so always longer.
  - Dummy leaves get no row and no proof. Only their hashes appear, as siblings in the real leaves'
    paths.
  - Why: the count on chain then shows only a power-of-two bucket, not the exact number of
    signatures (§2.3).
  - Dummy leaves are sorted with the real leaves by hash.
- **Empty batch:** none. A day with no signature writes nothing on chain (§3).
- **Test data.** RFC 9162 has no test vectors of its own. The libraries use the public vectors of
  the Certificate Transparency reference code (transparency-dev `merkle`, compact-range and
  inclusion-proof test data) plus Levyrail's own (§9).

### 2.3 Batches

- **A batch is a set of signatures that had no batch when it was built**, among those with
  `signed_at` before the batch's cut time. `signed_at` is `statement_timestamp()` of the signature's
  insert (ADR-018a §2.4), not its commit time, which is why a late commit can happen. Its label
  `period` is the UTC date of the day before the cut.
- **The database's clock sets both.** `cut_at` is midnight UTC of the database's `now()`, and
  `period` is derived from `cut_at` in UTC, both inside `record_anchor_batch` (§6), as `signed_at`
  is. The worker's clock never sets either.
- **Which signatures, exactly.** The worker reads the eligible signatures ordered by
  `(signed_at, id)` and takes at most 2^20 of them, the oldest first. Any rest waits for the next
  batch, with an alert. Only after that choice are the leaves sorted by hash (§2.2).
- **No completeness check.** The database checks that each leaf it is given is eligible, and does
  not check that every eligible signature was given (§6). A signature the worker did not see
  simply joins a later batch. Completeness is never claimed (§4.3).
- **What a late signature means.** Take a signature whose `signed_at` is 23:59:59.9 but which
  committed after the batch was built. It joins the next day's batch. Nothing is missed and nothing
  appears twice: membership is recorded once per signature (a unique index), never derived from
  `signed_at` alone.
- **The batch records** `period`, `cut_at`, `tree_size` and `root`, and, per leaf, `leaf_index`,
  `leaf_hash`, the salt and the inclusion path. The batch row holds only hashes and counts. The
  salt is secret and lives only in the tenant's leaf row (§6).
- **What `tree_size` discloses.** It is public on chain, and it shows the day's number of
  signatures, across every tenant, only up to a power-of-two bucket (§2.2).
  - At debut scale one or two tenants make most signatures, so the bucket is close to their
    volume.
  - A tenant that knows its own count learns the bucket of everyone else's.
  - Accepted as a residual risk (§8). C2's public metrics (ADR-022, in review) show daily
    totals anyway.

## 3. Schedule

- **When:** one batch per UTC day. The cut is at 00:00 UTC and the build job runs from 00:15 UTC,
  so most signatures with `signed_at` before the cut have committed (§2.3 covers the rest).
- **The build** (one transaction, rule 3) does four things:
  1. records the batch, its leaves and their paths;
  2. sets the batch's state to `built`;
  3. writes its event;
  4. enqueues one `anchor_send` job per configured chain.
- **One chain does not block the other.** Each chain's anchor has its own state (§5.3). A day's
  batch can be anchored on Base while Solana is slow, and the receipt shows each chain separately
  (§4).
- **The worker builds; the database checks** (§6). The worker computes the tree. The database
  stores a batch only after recomputing, for every real leaf, its leaf hash from the stored JWS
  parts and its path up to the root. A bug in the worker therefore cannot store a proof that does
  not check.
- **If the database refuses the batch** (`anchor_batch_mismatch`, for example because an org was
  erased between the worker's read and the record), nothing is stored. The job runs once more from
  a fresh read. A second refusal raises an alert and defers the job by 1 hour.
- **Missed days.** If the build did not run (the worker was down), the next run builds one batch
  per missing day, each with its own cut, oldest first. A day is never folded into another day's
  label.
- **A chain added later.** A chain added to `LEVYRAIL_ANCHOR_CHAINS` anchors only batches built
  after it was added. Older batches are never anchored there afterwards.
- **A chain listed but off.** A chain in `LEVYRAIL_ANCHOR_CHAINS` that a missing or refused setting
  turns off is still in each batch. Its sends and checks wait with `anchor_chain_off`, and it
  anchors those batches once it is on, so no day is dropped while a setting is fixed.

## 4. The proof on the receipt

### 4.1 The field `anchors[]`

There is one entry per signature that is in a batch, on the private receipt
(`GET /v1/actions/{id}/receipt`) and, for an eligible action, on the public receipt. Each entry is
a JSON object of the schema `levyrail.receipt_anchor.v1`:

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

- **What is outside the signature.** Nothing in this object is signed by the receipt key, and none
  of it needs to be. `path` and `root` are checked by recomputing them from the salt and the JWS.
  `chains[]` is checked by reading the chain (§4.2).
- **`salt`** is the leaf's 32-byte salt (§2.1), in lower-case hex. It is served only in this
  receipt's own entry. After an erasure there is no entry, so nothing is served.
- **`receipt_version` and `kid`** are labels that point at the matching entry of `signatures[]`.
  The verifier refuses an entry whose labels differ from its JWS (as ADR-018 §6 step 2).
- **Order.** `anchors[]` follows the order of `signatures[]` (ADR-018 §4). `chains[]` is sorted by
  `chain`, byte by byte.
- **`period`** is `YYYY-MM-DD`. On chain it is the same date as the digits `YYYYMMDD` (§5.1). The
  proof does not bind it to any time, and a verifier never uses it as a time claim. Only the
  block's time is one.
- **`block_time`** is in the format of ADR-018 §2.
  - Base: the block's `timestamp`.
  - Solana: `getBlockTime` of the slot at `finalized`, in whole seconds, so the milliseconds are
    `.000`.
  - Until Solana returns a time, the chain's status stays `pending`.
- **`status`** is public, and maps the internal state of the `(batch, chain)` (§6) like this:

  | Internal state (latest attempt)                        | Public `status` | `tx`, `block`, `block_time` |
  | ------------------------------------------------------ | --------------- | --------------------------- |
  | no attempt yet (incl. `insufficient_funds`, `fee_cap`) | `pending`       | `null`                      |
  | `sent`                                                 | `pending`       | `null`                      |
  | `expired` or `failed` (a new attempt follows, §5.3)    | `pending`       | `null`                      |
  | `anchored`                                             | `anchored`      | the landed attempt's values |
  | `unknown`                                              | `unknown`       | `null`                      |
  - `anchored` means final, and confirmed by two independent sources (§5.2).
  - `tx` is `null` until `anchored`, so a reader is never shown a transaction that may never land.
    When it is set, it is the attempt that landed.
  - `block` is a decimal string.

- **Numbers.** `tree_size` and `leaf_index` are the only numbers. Both are below 2^31 (a batch is
  capped at 2^20 leaves, §6), so every JSON reader parses them exactly.
- **`[]` means "not anchored yet".** That covers a signature newer than the last build, and a
  receipt that is not signed. It is never an error. Sandbox and test-network actions are not
  signed (ADR-018a §2.5, ADR-019 §2.9), so they are never anchored either.

**Two more entry schemas (amended 25/12/2026, ADR-034 §3.3).** Each has the keys and rules of
`levyrail.receipt_anchor.v1` above, except its labels. A verifier refuses an entry whose `schema`
is not the one of the JWS it is checked against, as `malformed` (§4.2 step 1), and never reads one
schema's entry with another's keys.

- **`levyrail.verification_anchor.v1`**, on a verification receipt: its labels are `kid` alone.
  There is no `receipt_version`, since a verification has one version. Each entry points at the
  matching `signatures[]` entry of that receipt.
- **`levyrail.confirmation_anchor.v1`**, beside a confirmation's JWS: its labels are
  `confirmation_id` and `kid`, which point at that confirmation's signature. It is served only with
  that confirmation: on the receipt's confirmation list (ADR-034 §3.3) and in an evidence pack's
  `anchors/<period>.json`.

The keys in order of the JSON above are, for the first, `schema`, `kid`, `period`, `tree_size`,
`leaf_index`, `salt`, `path`, `root` and `chains`; for the second, `schema`, `confirmation_id`,
`kid` and the same seven. `confirmation_id` is a lower-case UUID. Nothing in either is signed by
the receipt key. A confirmation's list of entries is `[]` until confirmation leaves enter the daily
batch (§2.1).

### 4.2 What the verifier libraries do

Both libraries do the same thing: TypeScript in `@levyrail/sdk`, and Python behind
`levyrail[verify]` (ADR-018 §6).

**`verifyAnchorProof(jws, anchor)` is off-line.** It needs no network and checks, in this order:

1. the schema (including a 32-byte `salt`);
2. that `0 ≤ leaf_index < tree_size`;
3. that `path` has exactly the length RFC 9162 gives for that index and size;
4. that the leaf hash computed from `salt ‖ jws` and `path` gives `root` (RFC 9162 §2.1.3.2);
5. that the JWS's `kid` and `receipt_version` match the entry's labels. For the two schemas below
   (amended 25/12/2026), the labels compared are `kid` alone, or `confirmation_id` and `kid`. An
   entry whose `schema` is not the one for the JWS's kind is `malformed` at step 1.

Results:

| Result           | Meaning                                        |
| ---------------- | ---------------------------------------------- |
| `included`       | Returned with `root`, `period` and `tree_size` |
| `not_included`   | The recomputed root differs                    |
| `label_mismatch` | The entry's labels differ from the JWS         |
| `malformed`      | Anything else                                  |

It does **not** check the signature. That is `verifyReceipt`. A caller checks both, and the
receipt-level helper below does.

**`checkAnchorOnChain(anchor, chainEntry, options)` is on-line, on the reader's own terms.**

- **Inputs.**
  - It reads the transaction from an RPC URL the caller passes. There is no default URL, and it
    never uses a URL from the anchor. The URL is `https`; plain `http` is accepted only for a
    loopback host (`localhost`, `127.0.0.1`, `[::1]`), since over plain HTTP anyone on the path
    can answer for the RPC.
  - It compares the transaction with `expectedAnchorAddress`, which is **required**, as
    `expectedIssuer` is in ADR-018 §6. Levyrail publishes its addresses (§5.4), and the caller
    chooses to trust them.
  - The options also take that address's validity window, `from` and `until` (`until` may be
    absent), as published in §5.4. The block's time must be at or after `from` and, when `until`
    is given, before `until`.
- **It checks four things:**
  1. the transaction exists on the named chain and is final (Base: the `finalized` tag; Solana:
     `finalized` commitment);
  2. it was sent by the expected address, in a block whose time is inside that address's window;
  3. its data is exactly the anchor record of §5.1 for this `period`, `tree_size` and `root`;
  4. the transaction succeeded: on Base, `status` `0x1`; on Solana, `meta.err` is `null`.

  "Sent by" and "data" are checked by chain:
  - **Base:** `from` is the address, `to` equals `from`, `value` is 0, and `input` is the record.
  - **Solana:** the fee payer (the first signer) is the address. The memo instruction's program id
    is exactly Memo v2, `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`, and it is the only
    instruction apart from compute-budget ones.

- **Results:**

  | Result         | Meaning                                                                |
  | -------------- | ---------------------------------------------------------------------- |
  | `anchored`     | Returned with the block's time                                         |
  | `not_found`    | The transaction cannot be found                                        |
  | `not_final`    | The transaction is not final yet                                       |
  | `wrong_sender` | Sent by another address, or by the expected address outside its window |
  | `wrong_data`   | The data does not match                                                |
  | `failed_tx`    | The transaction did not succeed                                        |
  | `source_error` | The RPC did not answer usably                                          |

- **Edges, decided in the library PR (ADR-023 PR 2b, 16/12/2026; amends this section).**
  - A chain entry without a transaction (`pending`, `unknown`) is `not_found`, with no call made;
    an entry or anchor out of the shape of §4.1 is `wrong_data`, with no call made.
  - Options out of form are the caller's error and throw; the receipt's data never does. They
    are: an RPC URL that is not `https`, or `http` for a host other than `localhost`,
    `127.0.0.1` and `[::1]`; a timeout that is not a whole number of milliseconds above 0 and at
    most one day; a `fetch` that is not a function; an address not of the entry's chain family;
    and a `from` or `until` that is not an RFC 3339 time from 1970 on. A time takes `Z` or an
    offset and an upper-case `T`, and a fraction is cut to milliseconds. Both SDKs read the same
    form (Python: `check_anchor_on_chain`, `from_`, `until`, `timeout` in seconds).
  - The address is checked against the entry's chain family, so an entry out of form is
    `wrong_data` before the address is looked at.
  - An answer out of shape is `source_error`, never a fact about the anchor. This covers a
    receipt, block, sender, recipient, value, data or status not of the JSON-RPC form, a receipt
    or re-read block of another block number, Solana account keys that are not parsed objects,
    instructions that are not objects, `meta` without `err`, and a transaction version other than
    `legacy` or `0`. A recipient may be `null` (a contract creation, so `wrong_data`) but not
    absent. A quantity has at most 64 hex digits (256 bits). A body is read up to 4 MiB, counted in bytes. A block hash is read only from
    a string. A block time after the end of year 9999 is `source_error`.
  - A source whose `eth_chainId`, or whose genesis hash (`solana:` and its first 32 characters), is
    not the entry's chain is `source_error`, as is an answer for another transaction.
  - Base: a transaction outside a block, without a receipt, above `finalized`, or whose block
    re-read by number has another hash is `not_final`. The block's time is that block's
    `timestamp`.
  - Solana: `getTransaction` at `finalized` returning nothing is `not_found` or `not_final` by
    `getSignatureStatuses` (with history); a transaction version above 0 (error -32015) is
    `wrong_data`; no `getBlockTime` yet is `not_final`. The anchor key is the fee payer and the
    only signer; another signer is `wrong_data`. So are an address lookup table, an inner
    instruction, and a memo instruction with account keys (§5.1).
  - The order of the checks is that of the list above: exists and final, sender and window, data,
    success. The first that fails gives the result.

- **No RPC needed.** A reader may also compare the transaction on any block explorer, by hand. The
  spec document (7685784813 point 2) shows how.

**`verifyReceiptAnchors(receipt, jwks, options)`** combines the two, **per signature**. For each
entry of `signatures[]` it:

1. finds its anchor entry;
2. runs `verifyAnchorProof`;
3. runs `checkAnchorOnChain` for each chain the caller asks for, if the caller gave RPC URLs.

It returns the results per signature and per chain.

- **"Existed by".** Signatures whose payload bytes are equal (a receipt re-signed after a
  revocation, ADR-018a §2.7) share the earliest time that any of them was anchored and checked on
  chain.
- An anchor never turns an invalid signature into a valid one.
- **Edges, decided in the library PR (ADR-023 PR 2b-iii, 18/12/2026; amends this section).**
  - An entry of `signatures[]` finds its anchor entry by both labels, `receipt_version` and
    `kid`. None is a `null` proof; two or more are `malformed`, and nothing is read for them.
  - The chain is read only for a signature whose own result is `valid`, `valid_key_retired` or
    `key_revoked` and whose proof is `included`; no other can be raised or lend a time. Reads
    are made once per record (chain, transaction, `period`, `tree_size`, `root`) and trusted
    address with its window (`from`, `until`).
  - **"Existed by"** is the earliest block, over the signatures with equal payload bytes that
    checked out, whose chain result is `anchored`; `existed_by_chain` names its chain. Beside an
    un-raised `key_revoked` it shows only that the bytes existed then, not that Levyrail made
    them (the anchor may be under a key already untrusted); a reader never compares it with
    `untrusted_from` to raise a signature itself.
  - **The raise.** A `key_revoked` signature becomes `key_revoked_anchored_before` only when an
    anchored block over equal payload bytes is strictly before its key's `untrusted_from`, and
    that block came from a signature whose key was trusted at it: `valid`, `valid_key_retired`,
    or `key_revoked` with the block strictly before that key's own `untrusted_from`. An anchor
    made under a key already untrusted never raises another signature: whoever held that key
    could have made those bytes (review of 18/12).
  - The result is bound to what a raise rests on: the receipt's `signatures` and `anchors`, the
    JWKS and the expected issuer. `verifyReceiptAnchors` reads its options once at entry (the
    issuer and a private copy of the trusted chains and addresses) and copies `signatures`,
    `anchors` and the JWKS once, each member read once and only as JSON sees it (own,
    enumerable string keys); it reads only those copies, so a change
    while it awaits is not read. The result records the canonical JSON of the copy. The verdict
    copies the whole receipt and the JWKS once at entry, verifies only that copy, and raises
    only if the copy's `signatures`, `anchors` and JWKS give the recorded canonical JSON (stale
    evidence fails closed). A value JSON has no form for (a function, a BigInt, an object with
    another prototype, deeper than 64) is copied as unreadable in its place: inside
    `signatures`, `anchors` or the JWKS nothing is then raised; elsewhere in the receipt it
    changes nothing. A proxy is read as the object it shows (Codex CX15-1664).
  - A revoked key without `untrusted_from`, with one that is not an RFC 3339 time, without an
    RFC 3339 `revoked_at`, or with an `untrusted_from` later than its `revoked_at`, is never
    raised and never lends a time.
  - The options name the trusted chains as `chains`, a map from CAIP-2 id to
    `{ rpcUrl, addresses: [{ address, from, until }] }`, each address tried in turn until one is
    not `wrong_sender`. Every entry is checked before any read and throws as `checkAnchorOnChain`
    would, even for a receipt without anchors. A chain left out is `not_checked`.
  - `verifyReceiptSignatures(receipt, jwks, { anchors })` takes the result of
    `verifyReceiptAnchors` made for that same receipt and JWKS object; any other value throws.

### 4.3 What anchoring proves, and what it does not

**It proves** that the JWS existed no later than the anchoring block's time on that chain, and
that Levyrail has not changed it since, because any change gives another leaf.

**This gives the verifiers one more result (amends ADR-018 §6 and §7).**

- **When it applies.** The JWS's key is revoked, and `checkAnchorOnChain` passed on the reader's
  own RPC with the reader's `expectedAnchorAddress` for an anchor of these payload bytes, in a
  block older than the key's `untrusted_from` in the JWKS. The result is then
  `key_revoked_anchored_before`.
- **`untrusted_from` (amends ADR-018 §5 and ADR-018a §2.3, §2.7).** Every revoked key in the JWKS carries
  it, next to `revoked_at`. It is the earliest time the private key may have been in other hands,
  and is never later than `revoked_at`.
  - `revoke_receipt_signing_key(kid, reason, untrusted_from)` takes it, set once with
    `revoked_at`.
  - For `lost`, it is `revoked_at`.
  - For `compromised` and `other`, the person revoking sets it. When nobody can say when a leak
    began, it is the key's `created_at`, and then the result never applies.
  - Why not `revoked_at` alone: the receipt key and the anchor keys are both on the worker (§8). An
    attacker holding both could sign a forged JWS and anchor it, all before anyone revokes the
    key. Only a time before the leak shuts that out.
- **The text:** "Signed with a key Levyrail later revoked; this receipt was anchored on <chain> on
  <date>, before the key was at risk."
- **Without the on-chain check**, the result stays `key_revoked`. `chains[]` from the receipt alone
  never gives it.
- **Its place in ADR-018 §6's order:** `valid` > `valid_key_retired` >
  `key_revoked_anchored_before` > `key_revoked` > ….
- It is never shown as `valid`. It never overrides `invalid_signature`, `malformed` or
  `wrong_issuer`.
- **What it does not say.** `untrusted_from` comes from Levyrail's own JWKS, and is Levyrail's
  own estimate. The result says only that the anchor is older than that estimate, never when the
  leak really began. The spec document says so, and the reader decides what weight it has.

**It does not prove** five things:

- that the receipt is true: as ADR-018a §3.2, it attests what Levyrail recorded;
- that the action happened at that time: only that the receipt existed by then;
- that a receipt was not left out. A reader cannot see receipts missing from a batch;
- anything about a receipt not yet anchored;
- anything if the reader trusts the wrong anchor address.

**Wording** (English; the UI translates):

| Case       | Text                                                         |
| ---------- | ------------------------------------------------------------ |
| `anchored` | "Anchored on <chain> on <date>", one line per chain anchored |
| `pending`  | "Anchoring on <chain>: in progress"                          |
| `unknown`  | "Anchoring on <chain>: held for review"                      |
| `[]`       | "Not anchored yet"                                           |

- `<chain>` is the name of the CAIP-2 id, and a test network is always named as one: "Base Sepolia
  (test network)", "Solana devnet (test network)". Staging therefore never says "Anchored on
  Base". The UI and the libraries' text take the name from the chain id, never from the
  environment.

- No text says "verified on chain", "immutable", "tamper-proof", "certified", "notarized",
  "timestamp proof" or anything that reads as a legal, tax or compliance claim (rule 10).
- Public pages and marketing say "anchored" only once anchoring runs on production mainnet.

## 5. On chain

### 5.1 The anchor record

**Base and Base Sepolia (EVM).**

- The anchor is a transaction of value 0 from the anchor address to itself. Its `data` is exactly
  44 bytes:

  ```
  "LRA1" (4 bytes ASCII) ‖ period as uint32 big-endian YYYYMMDD (4) ‖ tree_size uint32 BE (4) ‖ root (32)
  ```

- There is no contract to deploy or audit. The record is read with `eth_getTransactionByHash`.

**Solana and Solana devnet.**

- The anchor is one instruction of the SPL Memo program v2
  (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`), with no account keys. The transaction is signed
  by the anchor key, which is the fee payer and its only signer, so the sender is the fee payer. The memo is exactly this ASCII string:

  ```
  LRA1:<YYYYMMDD>:<tree_size in decimal, no leading zero>:<root, 64 lower-case hex>
  ```

- It is read with `getTransaction` (`jsonParsed`, `maxSupportedTransactionVersion: 0`). The
  instruction must be the transaction's only non-compute-budget instruction.

**Rules for both chains.**

- One record covers one batch. `LRA1` is the record version: a change of format is a new ADR and a
  new tag.
- **Networks come from the environment only** (rule 16):
  - `LEVYRAIL_ANCHOR_CHAINS`, e.g. `eip155:8453,solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`
    (production) or `eip155:84532,solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (staging: Base Sepolia
    and Solana devnet).
  - **Production refuses a test network**, and every other environment refuses a mainnet. The
    check runs at start-up on `LEVYRAIL_ENV`, matched exactly (`production`, `staging`,
    `development`; docs/review-checklist.md §7). Only `production` may anchor on a mainnet, and it
    may anchor only there. An unset or unknown value turns anchoring off. A refused configuration
    turns anchoring off, with a log line; it never falls back to another network. The worker logs
    its notes at start (`anchor_off`, `anchor_chain_off`, `anchor_source_refused`,
    `anchor_chain_on`; never a key, an address or a URL). The worker serves no `/ready`, so a
    `/ready` detail waits for an API-side read (issue #1624).
  - **The worker anchors only from a published address** (#1628, C4's condition 2 for PR 5b). It
    reads `LEVYRAIL_ANCHOR_ADDRESSES`, the list the API serves (§5.4), with the API's checks: the
    contract, and the network rule above. An unset list (`anchor_off reason=addresses_unset`) or
    a refused one (`anchor_off reason=addresses_refused`, refused whole, never trimmed) turns
    anchoring off. A chain is on only when its key's derived address equals that chain's open
    entry (`until` null) and that entry's `from` has passed at start-up. Otherwise it reads
    `anchor_chain_off chain=<id> reason=address_not_published`, with no address. The check runs
    once, at start-up. A rotation therefore publishes the new entry, with its `from` at or before
    the restart, on the API and the worker (the same value on both, runbook anchor-wallets.md),
    then restarts the worker with the new key. A rotation published ahead of time leaves the chain
    off until a restart after its `from` (it fails closed).
  - A proof names its chain by CAIP-2, so a test-network anchor is never shown as mainnet.

### 5.2 Sources and finality (reused from ADR-019 §2.4, §2.6 and ADR-019a §3)

- **Two sources, as for x402.** `anchored` needs two independent sources of the worker's
  `LEVYRAIL_CHAIN_RPC_*` variables to agree on five things:
  - the transaction;
  - its success (Base `status` `0x1`, Solana `meta.err` `null`);
  - its finality;
  - its block (hash or slot);
  - its data, with the checks of §4.2.

  One usable source gives at best `pending`.

- **Same variables, same rules.** These are the same variables, labels, independence checks and
  redaction as ADR-019 §2.6. No new variable holds a URL.
- **Finality is the chain's own:**
  - Base: the block number is at or below `finalized`, and the block hash re-read by number
    matches;
  - Solana: `finalized` commitment.

### 5.3 Sending, and rule 5

Sending a transaction is a mutating external call. **Rule 5 applies in full:**

1. **Record the attempt first.** The `anchor_send` job first checks the balance and the fee
   (items 5 and 6). Only then does it get what the transaction needs: on Base a nonce from the
   database (item 7), and on Solana a fresh `finalized` blockhash. A deferral therefore never
   burns a blockhash. It then builds and signs the transaction locally. In one transaction it then
   records:
   - the attempt;
   - the signed raw transaction;
   - its hash (Base) or signature (Solana);
   - on Base, the nonce;
   - on Solana, the blockhash and its `lastValidBlockHeight`.
2. **Then send.** Only after that commit does it send the bytes, once, to one source: the
   network's `_1` variable of ADR-019 §2.6.
3. **No automatic resend while the outcome is unknown.** A send that errors, times out or loses its
   answer is reconciled by reading only. The `anchor_check` job uses the backoff of ADR-019 §2.5
   (from 1 minute, doubling, at most 1 hour between reads) and reads the transaction by its
   recorded hash or signature on both sources. On Solana, `getSignatureStatuses` is always called
   with `searchTransactionHistory: true`, so an old landed transaction is never read as missing.
4. **Outcomes:**
   - **Final with the right data:** `anchored`.
   - **Solana, never landed:** the recorded `lastValidBlockHeight` is below the `finalized` block
     height on both sources, and neither source knows the signature in a status answer whose slot
     is at or above that finalized block's slot. The transaction can then
     never land, so the outcome is known: `expired`. With one usable source the state stays as it
     is and the read is repeated. A **new** attempt, with a new blockhash, is
     allowed, because this is not a resend of an unknown outcome.
   - **Base, nonce used by something else:** both sources show the address's nonce at `finalized`
     above the recorded nonce, and no hash Levyrail recorded on that nonce, for any batch, is in a
     block. The transaction can never land, so the outcome is known: `failed`, reason
     `nonce_consumed`, with a key alert, since only the anchor key can use that nonce. No new
     attempt follows on its own: later Base sends from that address wait for a person (item 7),
     as with `unknown`, since the key may be in other hands. Because Base sends go one at a time (item 7), Levyrail's own attempts
     never share a nonce except as a manual replacement, so this alert is never set off by
     Levyrail's own transactions.
   - **Base, still not seen 24 hours after the attempt was recorded:** `unknown`, held for review.
     The clock starts at the attempt's record time, not `sent_at`, which is empty if the worker
     stopped between recording and sending. An EVM transaction has no expiry that a read can
     prove.
     - The runbook (C2) gives the steps: read the nonce at `finalized`, and look at a block
       explorer.
     - A person may rebroadcast **the same recorded raw bytes**. The ops script records that as an
       event with the person's name.
     - A transaction stuck below the base fee does not move when rebroadcast. The person may
       instead sign a replacement with the **same nonce** and a higher fee. The ops script records
       it as a new attempt row on that nonce, before it is sent.
     - Reconciliation then reads **every** recorded hash of that nonce. Whichever one lands is
       `anchored`, and the nonce makes sure at most one can land.
     - All of this is a person's decision, never the worker's.
     - While a Base anchor is `unknown`, later Base sends wait (item 7). Their batches stay
       `pending` on Base, and Solana is not affected.
   - **Base, included but reverted** (`status` `0x0`, e.g. out of gas): `failed`, a known outcome.
     A new attempt with a new nonce is allowed: at once after the first two reverted attempts of the
     (batch, chain); after the third and every later one, 24 hours later, so a batch that keeps
     reverting costs at most one fee a day from then on (F14-7, migration 0197).
   - **Solana, included with an error** (`meta.err` set on both sources; a well-formed memo never
     fails): `failed`, a known outcome, with an alert. The transaction can no longer land or
     expire, so a new attempt is allowed, 24 hours later: a repeated failure is a fault for a
     person, and costs at most one fee a day (issue #1578).
5. **Balance.** Before sending, `anchor_send` reads the wallet's balance. If it is below the
   configured floor (`LEVYRAIL_ANCHOR_MIN_BALANCE_<CHAIN>`, in the chain's smallest unit, parsed as
   `bigint`; a value that does not parse turns anchoring off for that chain, as in §5.1), it does
   not send:
   - the chain's state stays `pending` with reason `insufficient_funds`;
   - an alert `anchor_wallet_low` is raised;
   - the job is deferred by 6 hours;
   - Đức tops up the wallet by hand (C2's runbook).

   No amount is a JS `number` (rule 1).

6. **Fees.** The worker sets fee limits from the environment (Base: max fee per gas; Solana: a
   compute-unit price and limit), each parsed as a `bigint` in the chain's smallest unit at
   start-up. A value that does not parse turns anchoring off for that chain, as in §5.1. On Base the L1 data fee is charged on top of the L2 gas and is
   not in `eth_estimateGas`. The 44-byte record keeps it small, and the balance floor of item 5
   covers it. A send whose estimated fee is above the cap is not made, and is
   alerted the same way. Expected cost is a few cents a day on each chain. The runbook gives the
   current figure, read before go-live, never a figure from this ADR.

7. **One send at a time, and the Base nonce from the database.**
   - **The database refuses a second live attempt** (`record_anchor_attempt`, §6). On a
     `(batch, chain)`, a new attempt is accepted only when there is none yet, or the latest one is
     `expired` or `failed`. While one is recorded, `sent` or `unknown`, it is refused. Rule 5 then
     holds in the database, not only in the worker.
   - **Base: one live attempt per address.** Under a per-address advisory lock,
     `record_anchor_attempt` refuses a Base attempt while any earlier Base attempt from that
     address, on any batch, is not yet `anchored`, `expired` or `failed`, and while a
     `nonce_consumed` failure from that address has not been cleared by a person
     (`record_anchor_manual`, action `clear_key_alert`).
   - **The nonce comes from the database**: the next nonce after the last one Levyrail recorded for
     that address, re-checked under the same lock when the attempt is recorded (§6). The worker passes the nonce it read at `finalized`
     (both sources). If that is higher than the allocated one, something else used the key: the
     attempt is refused, the worker raises a key alert and records a `nonce_consumed` event in its
     own transaction (§6), and nothing is sent until a person has cleared it (C2's runbook). The worker never takes a nonce from `getTransactionCount(pending)`.
   - A manual replacement (item 4) is the only attempt that reuses a nonce, and it is recorded by
     the ops function on the nonce it replaces.

8. **Gas is Levyrail's own cost (rule 7).** Each transaction that landed, reverted ones included,
   records its fee once, keyed by its hash or signature:
   - **Base:** `gasUsed × effectiveGasPrice + l1Fee`, from `eth_getTransactionReceipt` (the
     receipt's `l1Fee`, Base being an OP Stack chain);
   - **Solana:** `meta.fee` from `getTransaction`.

   It is a `bigint` in the chain's smallest unit (wei, lamports), read by the reconciliation that
   finds the transaction, and stored in `receipt_anchor_attempts.fee_paid` (§6). A transaction that never landed
   (`expired`, `nonce_consumed`) costs nothing and records nothing. This cost is never in a
   tenant's budget, usage or receipt. C2's operator view may sum it.

**The write port `anchor_send` is not `chain_read`.** It is a separate port, used by these jobs
only. It sends the anchor wallet's own signed transactions, and nothing else.

- **Base:**
  - writes with `eth_sendRawTransaction`;
  - reads with `eth_chainId`, `eth_getTransactionCount` (`finalized` only, item 7),
    `eth_getBalance`, `eth_feeHistory` and `eth_estimateGas`.
- **Solana:**
  - writes with `sendTransaction`, with `skipPreflight` false and `maxRetries` 0, so the RPC node
    does not resend on its own;
  - reads with `getLatestBlockhash` (`finalized`), `getBalance` and `getBlockHeight`.
- **Guards:**
  - it refuses any transaction that is not an anchor record of §5.1 from the configured address
    to itself (Base) or with only the memo instruction (Solana). A test proves it cannot send a
    transfer.
  - The bounded-http limits and the origin rules of ADR-019 §2.7 apply.

`chain_read` (ADR-019 §2.7) gains `eth_getTransactionByHash` for EVM, and `getSignatureStatuses`,
`getBlockHeight` and `getEpochInfo` (the finalized bank's slot and height, each at `finalized`
only) for Solana. All four are reads; the methods it refuses stay refused. Slots and heights are
different counters (skipped slots have no block), so the status answer of item 4 is held to the
finalized slot from `getEpochInfo`: its `context.slot` must be at or above it, or the read
settles nothing.

### 5.4 Keys, wallets and the published addresses

- **Keys.** One anchor key per chain, held as a `sync: false` secret on the **worker only**
  (`LEVYRAIL_ANCHOR_KEY_BASE`, `LEVYRAIL_ANCHOR_KEY_SOLANA`).
  - Each key is separate from the receipt-signing key, and from anything that touches a customer.
  - The wallet holds a small float only, topped up by Đức by hand (C2's runbook: target and cap).
  - Levyrail holds no customer funds (rule 10). The wallet holds Levyrail's own operating money for
    fees.
- **If a key leaks**, an attacker can write records from Levyrail's address. They still cannot make
  a forged receipt pass. The JWS signature is checked separately, and an anchored root over a
  forged JWS proves only that the forged JWS existed.

  The harm is the float and noise. The response:
  1. move to a new address;
  2. publish it with a `from` date;
  3. mark the old one with an `until` date in the addresses document below.

  Records from the old address after `until` are then `wrong_sender`.

- **The published addresses:** `GET /.well-known/levyrail-anchor-addresses.json` (C2's route, no
  credential, `Cache-Control: public, max-age=300`). It returns `issuer`, plus per chain its CAIP-2
  id, the address, `from` and `until`. The same list is in the spec document and the libraries'
  README. The libraries never fetch it on their own (as ADR-018 §6).

  **Where the list comes from (amendment, PR 5b, agreed with C4 in 7785509986).** From the
  environment, not a table: it changes a few times a year, and a table would be a migration for
  that. `LEVYRAIL_ANCHOR_ADDRESSES` is a JSON array of `{chain, address, from, until}`, with the
  **same value on the API and the worker**. It is not a secret and not a trust input: the libraries
  take the addresses they trust only from their options.
  1. **Entries are never removed.** A receipt anchored from a retired address must stay explainable,
     so a closed entry keeps its `from` and `until` for ever, and the runbook says "never delete an
     entry; close it with `until`". The API serves the list sorted by chain, then `from`, and
     refuses it whole (503, `no-store`, a log line with a reason and no value) when it does not
     meet the contract: windows of one chain overlapping, a second open entry for a chain, an
     address of the wrong family, `until` not after `from`, a chain off the closed list, or a key
     the contract does not name. It never trims a list to what looks right.
  2. **The worker's check is the gate.** The worker anchors on a chain only when the address derived
     from that chain's key equals that chain's open entry. A test has them differ; the log line
     names the chain only, never an address or anything of the key. (C1, with the worker start-up
     check of PR 4.) The API does not try to detect a mismatch with the worker.
  3. **Network by environment, on both services.** With `LEVYRAIL_ENV` exactly `production` only
     mainnet CAIP-2 ids are accepted; with `staging` or `development` only the test networks; any
     other value serves nothing. An unknown CAIP-2 id is refused. The API does this in PR 5b; the
     worker's half is C1's (the worker does not read the variable before that PR).
  4. **Setting the same value on both services is a deploy step of the maintainer** (Render), in the
     numbered steps of `docs/runbook/anchor-wallets.md` §6.

## 6. Database (a `need-migration` for C1)

The exact shape is C1's. This is what the rest of this ADR relies on.

**An exception to rule 2's RLS, stated.** `receipt_anchor_batches`, `receipt_anchor_attempts` and
`receipt_anchor_events` are global tables. They have no tenant column, and they hold only hashes,
counts and Levyrail's own transactions.

- They get RLS on, with a `USING (true)` `SELECT` policy only for the roles given `SELECT` in the
  table below, and no write policy. The grants per role are written out below.
- The tenant two-tenant test covers `receipt_anchor_leaves`, the only table with tenant rows.

**Grants per role** (no role gets `UPDATE` or `DELETE` on any of the four tables, except the one
`UPDATE` named below; all writes go through the owner functions):

| Table                     | `levyrail_api`               | `levyrail_worker`           | ops role (§6.1) |
| ------------------------- | ---------------------------- | --------------------------- | --------------- |
| `receipt_anchor_batches`  | `SELECT`                     | `SELECT`                    | owner (§6.1)    |
| `receipt_anchor_leaves`   | `SELECT`, own org only (RLS) | own org, inherited (§6.1)   | none            |
| `receipt_anchor_attempts` | none                         | none (owner functions only) | owner (§6.1)    |
| `receipt_anchor_events`   | none (the receipt function)  | none (owner functions only) | owner (§6.1)    |

- `INSERT` on every table is by the owner functions only.
- The only `UPDATE` is `receipt_anchor_attempts.sent_at` and `fee_paid`, each from `null` once, by
  an owner function. A `BEFORE UPDATE` trigger refuses any other change, any change to a value
  already set, and any writer but the owner.
- `DELETE` is refused on all four, except the erasure pass on `receipt_anchor_leaves`.

**`receipt_anchor_batches`** is global: no `org_id`, since the batch mixes tenants and holds only
hashes and a count. It has one row per `period` (unique), with `cut_at`, `tree_size`, `root` (32
bytes), `built_at` and the build job.

- Read as in the grants table; only the owner function writes it.
- It is append-only.
- `cut_at` and `period` are set by `record_anchor_batch` from the database clock in UTC (§2.3).

**`receipt_anchor_leaves`** is a tenant table: `org_id`, row-level security, and a same-tenant check
against `receipt_signatures` and `actions`. It has one row per signature (unique `signature_id`),
with `batch_id`, `leaf_index`, `leaf_hash`, `salt` (32 bytes) and `path` (concatenated 32-byte
hashes, length checked against `tree_size` and `leaf_index`). `(batch_id, leaf_index)` is unique.

- It is append-only.
- **A tenant reads only its own rows.** The siblings in its path are hashes, which reveal nothing
  of other tenants (§2.1).
- **Erasure** (ADR-018a §2.8) deletes the org's rows, **before** its `receipt_signatures` rows,
  in the same erasure pass. That deletes the salts, so the live database can no longer rebuild
  those leaves (§2.1).
  - The salt is never written to a job row, an event, a log or an archive; it exists only in
    this table and in the receipt served to its own tenant.
  - Database backups keep it until their retention ends. C2's runbook states that window, and
    the claim "Levyrail can no longer prove it" holds from then on.
  - The table carries `zz_erasure_guard('refuse')` (0065) and joins the completeness test.
  - The batch row and the chain record stay: they hold no data of the org.
  - The org's leaf hashes stay as siblings in other orgs' paths, which reveals nothing (§2.1, §8).

**`receipt_anchor_attempts`** is global. It has one row per attempt per chain:

| Column                    | Notes                             |
| ------------------------- | --------------------------------- |
| `batch_id`                | the batch                         |
| `chain`                   | CAIP-2                            |
| `attempt`                 | number of the attempt             |
| `from_address`            | the anchor address                |
| `raw_tx`                  | the signed raw transaction        |
| `tx_id`                   | hash (Base) or signature (Solana) |
| `nonce`                   | Base only                         |
| `last_valid_block_height` | Solana only                       |
| `recorded_at`             | when the attempt was recorded     |
| `sent_at`                 | when it was sent, or `null`       |
| `fee_paid`                | §5.3 item 8: `bigint`, or `null`  |
| `made_by`                 | `worker`, or the person (ops)     |

- No runtime role reads it. Only the worker's owner functions and the ops script do.
- It is append-only, except that `sent_at` and `fee_paid` are each set once (the trigger above).
- `tx_id` is unique, so a fee is recorded once per transaction.

**`receipt_anchor_events`** records the batch's `built` event (its `chain` is `null`), then the
state of each `(batch, chain)`. Only the worker's functions write it. The API reads it only
through the receipt function that builds `anchors[]`.

- **It is append-only.** Each change of state commits with its event and its next job in one
  transaction (rule 3).
- **States:** `pending`, `sent`, `anchored`, `expired`, `failed` and `unknown`. Reasons include
  `insufficient_funds`, `fee_cap`, `sources_disagree`, `not_found`, `nonce_consumed`,
  `manual_rebroadcast`, `manual_replacement` and `key_alert_cleared`.
- **When a state is `anchored`,** the evidence of the two reads is stored with it (rule 6): the
  block number and hash or slot, the block time, the source labels, and the time read. It holds
  no URL and no key.

**Functions** are owner functions. `EXECUTE` is granted to `levyrail_worker` only, and the claim is
checked as in ADR-018a §2.4.

- **`anchor_batch_input(job, claim)`** is a plain read. It takes `cut_at` from the database clock
  (§2.3) and returns it with the oldest eligible signatures by `(signed_at, id)`, at most 2^20,
  with their `kid`, payload and signature. Eligible means:
  - `signed_at` before `cut_at`;
  - no leaf row yet;
  - the org not erased;
  - the action is neither sandbox nor on a test network (ADR-016 §2.2, ADR-019 §2.9). These are
    never signed today, so this is defence in depth, written out.
- **`record_anchor_batch(job, claim, cut_at, tree_size, root, leaves[])`** derives `period` from
  `cut_at` in UTC, takes an advisory lock on the period, then checks five things:
  1. no batch exists for the period; `cut_at` is today's or yesterday's midnight UTC by the
     database clock (`date_trunc('day', now() at time zone 'UTC')` or one day before); and the
     period is later than the latest batch's (missed days, §3, are built oldest first);
  2. each leaf's signature is still eligible, under the erasure gate as in ADR-018a §2.8;
  3. each leaf hash, recomputed from the given salt and the stored JWS parts, matches;
  4. each path reaches `root` with `sha256()`;
  5. the leaf indexes are distinct and below `tree_size`.

  Only then does it insert the batch, the leaves and the `built` event, and enqueue the sends. A
  failed check is refused (`anchor_batch_mismatch`) and stores nothing (§3). Rebuilding the JWS
  needs its header bytes: the fixed JCS header of the `kid` (ADR-018 §4), base64url-encoded in SQL.
  C1 may store it per `kid` instead.

- **`anchor_next_nonce(job, claim, address, finalized_nonce)`** is a plain read: the next nonce
  after the last one Levyrail recorded for that Base address, or `finalized_nonce` when Levyrail
  has recorded none (the first send from a new address). The worker signs with it.
- **`record_anchor_attempt(job, claim, from_address, raw_tx, tx_id, nonce, finalized_nonce, …)`**
  (the batch and chain from the job; as built in §6.1)
  enforces §5.3 item 7 in the database, in one insert, under an advisory lock on the anchor
  address (Base and Solana alike; the function alone enforces "one live attempt", and the schema
  backs only the worker's nonces, §6.1):
  - it refuses a second live attempt on the `(batch, chain)`;
  - on Base, it refuses while an earlier attempt from the address is not final;
  - on Base, it refuses unless `nonce` is still the next one, so a nonce read before a concurrent
    insert is refused, and the worker reads again;
  - on Base, it refuses while an uncleared `nonce_consumed` failure exists for the address;
  - on Base, when `finalized_nonce` is above the next nonce, it returns `anchor_key_nonce_ahead` without
    inserting. A refusal rolls back, so the worker raises the key alert and records the
    `nonce_consumed` event through `record_anchor_state`, in its own transaction.
- **`record_anchor_state`** and the ops function **`record_anchor_manual(batch, chain, action,
person)`** cover the rest.

**`receipt_signing_keys`** (ADR-018a §2.3) gains `untrusted_from`, set once together with
`revoked_at` by `revoke_receipt_signing_key(kid, reason, untrusted_from)`, checked to be at or
after `created_at` and at or before `revoked_at`, and `revoked_at` itself when the reason is
`lost` (§4.3). Keys revoked before this migration get `untrusted_from = created_at`, so the new
result never applies to them.
The public key list shows it at once, and a cached copy can be up to five minutes old (ADR-018 §5).

**Jobs: a separate global queue.** `anchor_build`, `anchor_send` and `anchor_check` live in their
own table, not in `jobs`. Nullable `org_id`/`action_id` on `jobs` would weaken the tenant
invariant of every other job (rules 2 and 16).

- The queue follows the one-queued-per-key pattern of ADR-018a §2.5. Its key is the batch and
  chain.
- No API role can see, cancel or enqueue these jobs; only the worker's owner functions touch the
  table.

### 6.1 Amendments from PR 3a (C1, 16/12)

These settle points that §6 leaves open or that the schema cannot hold as written. They change no
receipt field and nothing on chain.

- **The "ops role" is the ops script, running as the tables' owner**, as for
  `receipt_signing_keys` (ADR-018a §2.3). `levyrail_ops` keeps no table privilege (0046, and the
  ops snapshot test). So `receipt_anchor_attempts`, `receipt_anchor_events` and the anchor queue
  have row-level security on, **no policy and no grant**. The `USING (true)` read policy of the
  first bullet of §6 applies to `receipt_anchor_batches` only, for the API role. A read grant to an
  ops role, if one is ever wanted, is a later migration with its own line here.
- **"One live attempt per `(batch, chain)`" is enforced by `record_anchor_attempt` alone**, under
  the advisory lock on the anchor address. It cannot be a partial unique index, because whether an
  attempt is live is read from the events, and a manual replacement (§5.3 item 4) is a second live
  attempt on purpose. What the schema does back is narrower: **the worker never records two
  attempts with the same nonce from one Base address** (a partial unique index on
  `(chain, from_address, nonce)` where `made_by = 'worker'`). A person's replacement on the same
  nonce stays possible.
- **`record_anchor_attempt` and `anchor_next_nonce` (PR 3b-ii(a)), as built.**
  `record_anchor_attempt(job, claim, from_address, raw_tx, tx_id, nonce, finalized_nonce,
recent_blockhash, last_valid_block_height) → attempt id` and `anchor_next_nonce(job, claim,
address, finalized_nonce) → bigint`. The batch and chain come from the live claim of an
  `anchor_send` job, never from a parameter, and `made_by` is always `worker`. It takes the
  address lock, then the batch lock. Refusals have their own SQLSTATE:

  | Code    | Name                     | When                                                                                     |
  | ------- | ------------------------ | ---------------------------------------------------------------------------------------- |
  | `LRA01` | `anchor_attempt_live`    | the `(batch, chain)` has an attempt that is not final, or is `anchored`                  |
  | `LRA02` | `anchor_address_busy`    | Base: an attempt from the address, on any batch, is not final                            |
  | `LRA03` | `anchor_key_alert`       | Base: a `nonce_consumed` of the address has no `key_alert_cleared` after it              |
  | `LRA05` | `anchor_nonce_stale`     | Base: `nonce` is not the next one (checked first, so a stale read never raises an alert) |
  | `LRA04` | `anchor_key_nonce_ahead` | Base: `finalized_nonce` is above the next one; nothing is inserted (§5.3 item 7)         |
  - **An attempt is final** once an event about it is `anchored` or `failed`, or `expired` on
    Solana only (a Base transaction has no expiry a read can prove, §5.3 item 4); or its
    `(batch, chain)` is `anchored`; or, on Base, another attempt on its nonce (chain, address,
    nonce) is `anchored` or `failed`, since the nonce is used and this one can never land. A
    `key_alert_cleared` is a person's acknowledgement, never an outcome, whatever attempt it names.
  - **A key alert does not move the nonce.** The next nonce is always one above the highest
    Levyrail recorded for the address (the finalized one for a new address). A person's clear
    lifts `LRA03`, so a false alarm (the finalized nonce back at the next one) sends again. A real
    gap keeps `LRA04`: the key was used outside Levyrail, and recovery is a new key and address
    (§5.4), never a skipped nonce. This makes precise "nothing is sent until a person has cleared
    it" of §5.3 item 7: the clear is needed, and for a used key it is not enough.
  - A `nonce_consumed` and its clear are ordered by `recorded_at`; both are written under the
    address lock (`record_anchor_state`, `record_anchor_manual`).

- **An event names what it is about.** `receipt_anchor_events` gains:
  - `from_address`, required for `nonce_consumed` and `key_alert_cleared`. The key alert is per
    anchor address, and the refusal `anchor_key_nonce_ahead` stores no attempt that could name it;
  - `attempt_id`, required with every state about an attempt (`sent`, `anchored`, `expired`,
    `unknown`, and `failed` except with `nonce_consumed` or `key_alert_cleared`), and checked to be
    an attempt of the same batch and chain, and of the same address when the event names one. After
    a manual replacement there are two attempts, and the event must say which one it is about.
- **Reasons go with fixed states:**

  | Reason                                     | State                  |
  | ------------------------------------------ | ---------------------- |
  | `insufficient_funds`, `fee_cap`            | `pending`              |
  | `nonce_consumed`, `key_alert_cleared`      | `failed`, Base only    |
  | `not_found`, `sources_disagree`            | `pending` or `unknown` |
  | `manual_rebroadcast`, `manual_replacement` | `sent`                 |

- **The worker reads leaves as the API role does.** `levyrail_worker` is a member of `levyrail_app`
  (0107) and inherits its `SELECT` on `receipt_anchor_leaves` under the same policy: the rows of the
  org its transaction's context names, and none with no context. A grant cannot be taken from one
  member only, and 0114 records the same for `receipt_signatures`. The worker's anchoring writes
  still go through the owner functions only.
- **`tree_size` is 16 to 2^20** (§2.2, §2.3: at most 2^20 leaves, padded to a power of two of at
  least 16), so a path holds 4 to 20 hashes (128 to 640 bytes). The schema checks both bounds.
- **`seq` counts per batch, across its chains**, so `record_anchor_state` locks the batch before it
  writes (PR 3b): the Base and Solana jobs of one batch may record at the same time.
- **The next cut (PR 3b; replaces check 1 of `record_anchor_batch` in §6, and the "midnight of
  `now()`" of §2.3).** One SQL function,
  `anchor_next_cut()`, used by `anchor_batch_input` and checked again by `record_anchor_batch`:
  the later of the latest batch's `cut_at` + 24 hours and the UTC midnight after the oldest
  eligible signature, if that is at or before today's UTC midnight; otherwise no cut, and nothing
  to build. All of it is computed in UTC (`date_trunc('day', …, 'UTC')`), whatever the session's
  `TimeZone`. So after an outage the missed days get one batch each, oldest first, each with only
  its own day's signatures (§3); a day with no signature gets no batch and no label; and a
  signature that commits after its day's batch was built joins the next batch built.
- **The cap is never a fold (replaces "the rest waits" of §2.3).** A batch holds every eligible
  signature signed before its cut, no fewer. When there are more than 2^20, `anchor_batch_input`
  and `record_anchor_batch` both refuse with `anchor_batch_too_large` (`LRA06`) and nothing is
  built; a subset is `anchor_batch_mismatch`. So a day's signatures are never moved into a later
  day's batch (a late signature, above, is the only exception: it committed after its day's batch).
- **`anchor_batch_input` returns the JWS** as the API serves it (rebuilt from `kid`, payload and
  signature in SQL), with `cut_at` and the signature id, not the three parts.
- **`record_anchor_batch` takes the chains and the leaves as data**:
  `record_anchor_batch(job, claim, cut_at, tree_size, root, leaves, chains)`. `leaves` is a JSON
  array of `{signature_id, leaf_index, salt, path}`, `salt` and `path` in lowercase hex. `chains`
  is the worker's `LEVYRAIL_ANCHOR_CHAINS` as CAIP-2 ids (§5.1's networks, the queue's check), at
  least one, no repeats, and all test networks or all mainnets (the receipt contract's one kind
  per receipt; a mix is `check_violation`). It
  serialises builds with one advisory lock (stronger than one per period), and refuses as
  `anchor_batch_mismatch` also a leaf whose signature is not before the cut and leaves whose order
  is not the order of their leaf hashes (§2.2). It writes the `built` event and, per chain, a
  `pending` event and one queued `anchor_send`, so every chain has a state from the start (§4).
  It does not finish the build job.
- **When the build job ends (PR 4).** The worker keeps the claim across missed days, one
  `record_anchor_batch` per day. When `anchor_batch_input` returns nothing, it defers the job to
  the next 00:15 UTC, whether or not a batch was cut at today's UTC midnight. That is the build
  `queue_anchor_build` would queue after a finish, so the outcome is the same, and a day with
  nothing to build never gets a new build due at once.
- **An erasure in flight** makes `record_anchor_batch` wait on the erasure gate and then fail with
  `LRE01` instead of `anchor_batch_mismatch`. Nothing is stored either way; the worker treats both
  the same (§3: one fresh read, then an alert and a 1-hour deferral).
- **`record_anchor_state` (PR 3b-ii(b)): the worker's transitions.**
  `record_anchor_state(job, claim, state, reason, attempt, from_address, sent, evidence, fee_paid)
→ seq`. The claim is checked first, before any lock or write. Base takes the anchor address's
  lock, then the batch's; Solana the batch's only. Each call writes one event (`made_by` `worker`,
  `seq` the batch's last + 1), at most one attempt update and its jobs, in one transaction (rule 3).
  Once the (batch, chain) has an `anchored` event, every state is refused. Anything not in this
  table is `check_violation`:

  | Job   | State, reason                                         | Needs                                                                                                                                 | Attempt           | Jobs                                                                   |
  | ----- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------- |
  | send  | `sent`                                                | the latest attempt, no event about it yet; `sent` true or false                                                                       | `sent_at` if true | send done; a check queued in 1 min                                     |
  | send  | `pending`, `insufficient_funds`/`fee_cap`             | no live attempt on the (batch, chain)                                                                                                 | –                 | send again in 6 h                                                      |
  | send  | `failed`, `nonce_consumed` (Base)                     | its `from_address`, no live attempt on the (batch, chain)                                                                             | –                 | send again in 1 h (`LRA03` until cleared)                              |
  | check | `anchored`                                            | a non-final attempt (any, after a replacement), `evidence` of the two reads (below), `fee_paid`                                       | `fee_paid`        | check done                                                             |
  | check | `expired` (Solana)                                    | the latest non-final attempt; `evidence.finalized_block_height` above its `last_valid_block_height`, `evidence.signature_found` false | –                 | check done; a send queued now                                          |
  | check | `failed`, no reason (Base, reverted)                  | a non-final attempt (any, after a replacement); the reads of `anchored` (below) and `evidence.receipt_status` 0 from both, `fee_paid` | `fee_paid`        | check done; a send queued now (in 24 h from the batch's 3rd revert on) |
  | check | `failed`, no reason (Solana, included with an error)  | a non-final attempt; the reads of `anchored` (below) and `evidence.meta_err` true from both, `fee_paid` (#1578)                       | `fee_paid`        | check done; a send queued in 24 h                                      |
  | check | `failed`, `nonce_consumed` (Base)                     | the latest non-final attempt; the event takes its address                                                                             | –                 | check done; no send (waits for a person)                               |
  | check | `unknown` (Base), none/`not_found`/`sources_disagree` | the latest non-final attempt, recorded 24 h or more ago                                                                               | –                 | check again in 1 h                                                     |
  - `sent` false is a send job reclaimed after a crash: its outcome is unknown, so it is never sent
    again (rule 5) and `sent_at` stays null.
  - A new send follows only an attempt that can never land: `expired` and a `failed` with no reason
    (Base reverted, Solana included with an error), each with its reads stored. Each chain names
    its own key, `receipt_status` on Base and `meta_err` on Solana, never the other's, and
    `anchored` names neither. So the events' evidence check widens: evidence comes with `anchored`,
    `expired` and a `failed` with no reason, and only with those.
  - `fee_paid` is an integer of at least 1 in the chain's smallest unit (wei, lamports), written once
    per attempt: no included transaction is free. An attempt without it has an unknown fee, never 0
    (rule 7).
  - `anchored` stores the two reads (§6, rule 6): `evidence.block` (an integer: the block number, or
    the slot), `evidence.block_time` and `evidence.read_at` (UTC timestamps), `evidence.sources`
    (two distinct labels, never a URL), and on Base `evidence.block_hash` (absent on Solana). A
    `failed` with no reason stores the same reads, so one wrong read can never queue a second send.
  - With `anchored` and a `failed` with no reason, `evidence.tx_id` is the named attempt's own
    `tx_id`: the reads are of that transaction, never of another one on the same nonce, and so is
    its fee.
  - `block_time` is stored as the reads gave it (0 to 6 fractional digits); the receipt's
    `anchors[]` reader normalises it to an ADR-018 §2 instant (#1504).
  - After a person's replacement, either transaction on the nonce may be the one included, so
    `anchored` and a reverted `failed` may name either. Once one is included the other is final
    (0124), and only then is a new send queued.
  - A send job records `pending` or `nonce_consumed` only while its (batch, chain) has no live
    attempt. A send job reclaimed after recording its attempt records `sent` with `sent` false.
  - A check read that settles nothing writes no event; the worker defers the check job
    (`defer_anchor_job`, backoff 1 min doubling to 1 h, §5.3 item 3).
  - A job put back while one of its queue key is queued ends as done. A new job is not queued when
    one of its key and kind is; a queued one of the other kind becomes the needed one, so the next
    step is never dropped.

- **`record_anchor_manual` (PR 3b-ii(c)): a person's steps.**
  `record_anchor_manual(batch, chain, action, person, attempt, from_address, raw_tx, tx_id) → uuid`,
  run by the ops script as the tables' owner. No runtime role may execute it (no `EXECUTE` grant;
  `PUBLIC` revoked). `person` is the operator's name, at most 200 characters of plain ASCII
  (letters, digits, space, `. _ @ -`, starting with a letter or digit), whose letters alone never
  spell `worker` in any case. It becomes the event's or attempt's `made_by`. It takes the same locks
  as `record_anchor_state` and is refused once the (batch, chain) is `anchored`. Each call is one
  transaction (rule 3). Anything not in this table is `check_violation`:

  | Action             | Chain | Needs                                                                                                          | Writes                                                           | Jobs                 |
  | ------------------ | ----- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------- |
  | `clear_key_alert`  | Base  | `from_address` with an open alert; the batch of its latest `nonce_consumed`; the clear must close it           | event `failed`, `key_alert_cleared`                              | a send now           |
  | `rebroadcast`      | both  | the latest non-final attempt, with an event already (its `sent`); no bytes (the stored `raw_tx` is sent again) | event `sent`, `manual_rebroadcast`; `sent_at` if null            | a check within 1 min |
  | `replace`          | Base  | a non-final attempt with an event already; `raw_tx`, and a `tx_id` no attempt uses (23505 otherwise)           | a new attempt with the stored `from_address` and nonce; no event | none                 |
  | `replacement_sent` | Base  | an attempt made by a person, not final, with no event about it yet                                             | event `sent`, `manual_replacement`; `sent_at`                    | a check within 1 min |
  - **No person's step comes before the worker's `sent`.** While the worker's attempt has no event
    (the send is in flight, or the worker stopped before recording it), `rebroadcast` and `replace`
    are refused. So the send job's `sent` is never refused, its job always ends, and a check
    follows (rule 5: the worker still never sends again on its own).
  - **Jobs.** The needed job (a send for a clear, a check otherwise) takes the place of a queued
    job of the (batch, chain) of the other kind, and brings a queued one of its own kind forward
    (a clear pulls the send job's 1-hour deferral to now). It is queued when none of the key is
    queued and none of its kind is claimed. So no person's step is left without the job that
    reconciles it.
  - `replace` returns the new attempt's id; the others return the event's id.
  - **The database cannot check that `tx_id` is the hash of `raw_tx`** (keccak256 is not in
    PostgreSQL). The ops script checks it before the call. The check job records `anchored` only
    from reads of a recorded `tx_id` **whose transaction carries the batch's record** (§5.3 item 4,
    "final with the right data"). A wrong pair can therefore never be `anchored`: at worst its check
    finds nothing and the attempt reaches `unknown`, for a person again. A person's replacement
    with other data (a cancel) that is included uses the nonce, so 0124 makes the other attempt
    final, and the check records it as a reverted `failed` or a `nonce_consumed`, never `anchored`.
    A **cancel** is exactly a transaction of the anchor address to itself on the attempt's nonce,
    value 0 and no data (`0x`): included and final on both sources (reverted or not), the reader
    answers `nonce_used` for it (F14-5). A replacement of any other shape (another record, another
    recipient, a value) is never read as used: it stays `sources_disagree`, so its attempt reaches
    `unknown` for a person, and the runbook's replacement carries the batch's record or is a cancel.
  - A replacement shares the nonce, so at most one of the attempts can land; reconciliation reads
    every recorded hash of the nonce (§5.3 item 4).
  - **An alert whose batch was anchored meanwhile** (from a rotated address) cannot be cleared: nothing
    is recorded on an anchored (batch, chain). Its address is retired (§6.1, key alerts), so the
    open alert blocks nothing else.

- **`anchor_job_input(job, claim)` (PR 4d, 0135): the one read of the send and check jobs.** The
  worker cannot read `receipt_anchor_attempts` (row-level security, no policy, no grant: first
  bullet), so this owner function, behind the live claim of an `anchor_send` or `anchor_check`
  job, returns the batch's record fields (`period`, `tree_size`, `root`), whether the
  `(batch, chain)` is `anchored`, and its attempts that are not final, oldest first: id, number,
  `from_address`, `tx_id`, nonce, `last_valid_block_height`, `recorded_at`, `sent_at`, and
  `last_state` (the state of the latest event about the attempt, or null). It writes
  nothing, and returns no `raw_tx` (no job sends recorded bytes again). A build job is refused
  (`check_violation`). Its claim check takes the job row `FOR UPDATE`, as every claimed call does.
  - A send job that finds a non-final attempt was reclaimed after recording it: it records `sent`
    with `p_sent` false on the latest listed attempt and never sends (rule 5). If that `sent` is
    refused (the attempt has an event already), the job only finishes; it still never sends.
  - A check job reads the listed transactions by their `tx_id`. An attempt whose `last_state` is
    `unknown` is not recorded `unknown` again: the job goes on reading it, and a landing is still
    `anchored` (§5.3 item 4).

## 7. Rejected

- **One transaction per receipt.** The cost grows with volume, and it would put one hash per
  receipt on chain, a per-tenant timing signal.
- **A smart contract (an anchor registry).** It is more code to audit and a deployment to protect,
  for no gain over a self-transfer with data that any explorer shows.
- **Ethereum Attestation Service on Base.** It is a sound option, but it ties the record to a
  contract and a schema registry. It is possible later as a second record of the same root.
- **OpenTimestamps (Bitcoin).** The founder chose Base and Solana. OpenTimestamps can be added later
  over the same root without changing the proof.
- **Putting the root or anchor inside the JWS.** That is impossible: the anchor comes after the
  signature. A later `schema` could sign a previous day's root, but that is not needed.
- **A leaf over the JWS alone, without a salt.** Ed25519 is deterministic, so whoever holds the key
  could match leaves by guessing payloads, and an erasure would not cut the link (§2.1).
- **Sorting leaves by `signed_at`.** That ties the proof to database clock ties. Sorting by leaf
  hash is stable.
- **Automatic rebroadcast of an unknown Base send.** Rule 5. A person decides (§5.3).

## 8. Residual risks (for the audit of 23/12, docs/audit/scope.md §4)

1. **The worker holds the anchor keys** and makes other external calls, as with the receipt key
   (ADR-018a §3.1). The harm to the wallet is bounded by the float (§5.4).
2. **One compromise of the worker yields both the receipt key and the anchor keys.** An attacker
   could then sign a forged JWS and anchor it before anyone notices. That is why
   `key_revoked_anchored_before` compares with `untrusted_from`, not `revoked_at` (§4.3). The
   result is only as good as Levyrail's estimate of when a leak began.
3. **Left-out receipts.** Levyrail could leave a receipt out of a batch, and a reader cannot see
   that. The proof shows inclusion, never completeness.
4. **Two colluding RPC providers** could make the worker record a false `anchored`. A reader who
   checks on their own RPC or an explorer is not affected.
5. **Daily volume is public, by bucket** (§2.3). At debut scale the bucket comes close to the
   largest tenant's volume.
6. **An erased org's leaf hashes stay in other orgs' paths and in the root.** Their salts are
   deleted, so they reveal nothing, to Levyrail as to anyone, once backup retention has passed
   (§2.1, §6). A copy of a receipt the holder
   kept, salt included, still verifies against the root; Levyrail can no longer prove it after
   the erasure.
7. **A Solana attempt's `lastValidBlockHeight` comes from the send source alone** (§5.3 item 4),
   bounded to at most 150 blocks above the finalized height. If that source answers lower than
   the true value, `expired` can be recorded while the transaction could still land; the new
   attempt may then land too: a second record of the same root, and a fee of the first that is
   never recorded. It is never a wrong `anchored`, and the cost is cents. A later port PR may add
   `isBlockhashValid` at `finalized` on both sources before `expired` (C13 N1 on #1587).
8. **Solana's `expired` needs sources with full history.** A pruned source answers an old landed
   transaction as absent. The Solana sources are documented as full-history providers in C2's
   runbook (C13 N2 on #1587).

## 9. Tests

1. **Merkle, both libraries.**
   - the transparency-dev reference vectors (§2.2);
   - every index of trees of size 1 to 65;
   - a wrong path length, an index out of range, a swapped sibling, a wrong or missing salt and a
     leaf with the `0x01` prefix each give the expected result.
2. **Shared vectors** (`tests/contract/fixtures/receipt-anchors/`). Each has a JWS, an anchor entry
   and an expected result, for `included`, `not_included`, `label_mismatch` and `malformed`. One
   file is used by both libraries.
3. **Anchor record.** The 44-byte EVM data and the Solana memo are built from a known batch and
   compared with fixed bytes. `checkAnchorOnChain` against a fake RPC gives each of its results,
   including `wrong_sender` for the right address outside its `from`/`until` window.
4. **Revoked keys.** `key_revoked_anchored_before` is given for an anchor older than
   `untrusted_from`, and not for one between `untrusted_from` and `revoked_at`.
5. **Database (C1)**, with two tenants and two sites:
   - **Membership.** A signature committed after the build joins the next batch, and no signature
     is in two batches. An org erased between the input read and the record makes the record fail
     with nothing stored, and the retry succeeds without it.
   - **Padding.** `tree_size` is a power of two, at least 16, and dummy leaves have no rows.
   - **The database's check.** `record_anchor_batch` refuses a wrong path, a wrong root, a wrong
     salt, a duplicate `leaf_index`, a missing leaf (a real leaf index the root needs, given no
     row) and an extra leaf (a leaf whose signature is not eligible).
   - **Clock.** `cut_at` and `period` come from the database clock in UTC; a future or
     non-midnight `cut_at` is refused.
   - **Inputs.** Sandbox and test-network actions are never returned by `anchor_batch_input`.
   - **Tenant isolation.** Org B never reads org A's leaves or paths, and erasure deletes org A's
     leaves and their salts and keeps the batch.
   - **Grants.** Each role's `SELECT`/`INSERT`/`UPDATE`/`DELETE` on the four tables is as in §6;
     `sent_at` and `fee_paid` cannot be set twice or changed.
   - **Rule 3.** Each state change commits with its event and job.
6. **Rule 5 (C1, worker with fake chains).**
   - A lost answer after sending is never resent automatically.
   - Base `unknown` after 24 hours waits for a person, and later Base sends wait behind it.
   - A Solana send past `lastValidBlockHeight` that neither source knows becomes `expired`, and
     then exactly one new attempt is made.
   - A reverted Base transaction becomes `failed`, then one new attempt is made.
   - A Base nonce used by something else becomes `failed` `nonce_consumed`, with an alert.
   - The database refuses a second live attempt on a `(batch, chain)`, a Base attempt while an
     earlier one from the address is not final, a stale nonce, and a `finalized` nonce above the
     allocated one (key alert, nothing sent).
   - Two batches' Base sends in a row never share a nonce, and never set off `nonce_consumed`.
   - After `nonce_consumed`, no Base send is made until a person clears it; a refusal for
     `anchor_key_nonce_ahead` stores nothing, and the worker's alert and event commit on their own.
   - The fee is recorded once per landed transaction, reverted included, as a `bigint`, and never
     in a tenant's usage or budget.
   - A manual replacement on the same nonce is reconciled across both hashes.
   - A failed Solana transaction (`meta.err` set) is never `anchored`: it becomes `failed`, with
     an alert, and a new attempt follows 24 hours later (#1578).
   - A worker stopped between recording and sending: the 24 hours count from `recorded_at`.
   - `insufficient_funds` and `fee_cap` send nothing.
7. **Ports.**
   - `anchor_send` refuses every method outside its list, and any transaction that is not an
     anchor record (a transfer, another recipient, another program).
   - `chain_read` still refuses every write.
   - With `LEVYRAIL_ENV` exactly `production`, a test network is refused; with any other value, a
     mainnet is refused; unset or unknown turns anchoring off.
   - A fee limit or floor that does not parse as a `bigint` turns that chain off.
8. **Receipts.**
   - `anchors[]` shows only the action's own entries, on both receipts.
   - `[]` before the build, and for sandbox or test-network actions.
   - `tx`, `block` and `block_time` are `null` unless `anchored` (§4.1 table).
   - A test-network chain is always named "(test network)".
   - The public receipt shows it only when the receipt itself is public.

## 10. Plan (each PR is `core`; C4 is the gate)

Target: done on 22/12, so the audit of 23/12 covers it (7685784813). If it is later, a separate
audit on 2–6/1, and the soft launch moves if it is still not done.

| PR  | Owner                   | What                                                                                                                                            |
| --- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | C3                      | The spec and contract: `anchors[]` on both receipts, `levyrail.receipt_anchor.v1`, the addresses route and its schema, all `planned`            |
| 2   | C3                      | The Merkle code, `verifyAnchorProof`, `checkAnchorOnChain` and `verifyReceiptAnchors` in `@levyrail/sdk` and in Python, with the shared vectors |
| 3   | C1                      | Migration and functions (§6)                                                                                                                    |
| 4   | C3 adapters + C1 worker | Ports `anchor_send` and the `chain_read` additions (C3), and the three jobs (C1), against fake chains                                           |
| 5   | C2                      | `render.yaml` (keys and floors, `sync: false`), the addresses route and the runbook; staging on Base Sepolia and Solana devnet first            |
| 6   | C8                      | The receipt UI (§4.3 wording)                                                                                                                   |

- **Go-live:** mainnet on production after a week of staging anchors without an `unknown`, and with
  Đức's go-ahead.
- **Status:** PRs 1 and 2 keep `planned` until production anchors on mainnet.

Code starts from 16/12 14:00, after the features and connectors already agreed, as the first item
of the grant group (7685784813).
