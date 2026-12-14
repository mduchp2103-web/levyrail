# ADR-023 — Anchoring signed receipts on Base and Solana

- Status: **Proposed** (debut blocker, founder 7685784813 point 1; ADR due Tue 15/12)
- Date: 2026-12-14
- Ticket: receipt anchoring (#278 7685784813) · hard rules 2, 3, 5, 6, 10 and 16
- Builds on: ADR-018 (the signed receipt and its JWS), ADR-018a (signatures and their storage),
  ADR-019 §2.4–§2.7 and ADR-019a (finality, two independent sources, the read port `chain_read`)
- Amends:
  - ADR-018 §6 and §7: one more verifier result, `key_revoked_anchored_before`, with its place in
    the order of results and its text (§4.3);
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
- **The leaf's data is the compact JWS**, exactly as the API serves it (ADR-018 §4): the ASCII
  bytes of `header.payload.signature`. The API rebuilds it from `kid`, `payload` and `signature`,
  and the header is fixed by the `kid`, so the bytes are the same every time.
- **A reader who holds the JWS can compute the leaf**, and needs nothing else. A reader who does
  not hold it learns nothing from the leaf. The JWS carries 64 bytes of signature that nobody can
  guess without the private key, so the leaf cannot be matched to an action by guessing its
  fields.

### 2.2 The tree

- **RFC 9162 §2.1, unchanged** (the Merkle Tree Hash of Certificate Transparency 2.0), with
  SHA-256:
  - leaf hash: `SHA-256(0x00 ‖ jws_ascii)`;
  - inner node: `SHA-256(0x01 ‖ left ‖ right)`;
  - a tree of `n` leaves splits at the largest power of two smaller than `n`, so no leaf is
    duplicated and no odd-node rule is needed.

  The `0x00`/`0x01` prefixes keep a leaf from being read as a node (second-preimage).

- **Using the RFC as it stands means** its inclusion-proof algorithms (§2.1.3) and the public test
  data of Certificate Transparency apply as they are. No home-made tree.
- **Leaf order:** ascending by leaf hash, compared byte by byte. The order then depends on no
  database id or clock. Two leaves cannot be equal, because each JWS is unique by
  `(action_id, receipt_version, kid)`.
- **Padding.** The real leaves are padded with dummy leaves up to `tree_size`, the smallest power of
  two that is at least 16 and at least the number of real leaves.
  - A dummy leaf's data is 32 random bytes from a CSPRNG, made fresh for each batch. It can never be
    a JWS, because a JWS always holds two `.` characters.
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
  `leaf_hash` and the inclusion path. All of these are hashes and counts; none is tenant data.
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
  "tree_size": 42,
  "leaf_index": 17,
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
      "tx": "<base58 signature>",
      "status": "pending",
      "block": null,
      "block_time": null
    }
  ]
}
```

- **What is outside the signature.** Nothing in this object is signed by the receipt key, and none
  of it needs to be. `path` and `root` are checked by recomputing them from the JWS. `chains[]` is
  checked by reading the chain (§4.2).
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
- **`status`:**
  - `pending`: not yet final on that chain, or not yet sent;
  - `anchored`: final, and confirmed by two independent sources (§5.2);
  - `unknown`: held for review (§5.3).

  `block` (a decimal string) and `block_time` are `null` unless the status is `anchored`.

- **Numbers.** `tree_size` and `leaf_index` are the only numbers. Both are below 2^31 (a batch is
  capped at 2^20 leaves, §6), so every JSON reader parses them exactly.
- **`[]` means "not anchored yet".** That covers a signature newer than the last build, and a
  receipt that is not signed. It is never an error. Sandbox and test-network actions are not
  signed (ADR-018a §2.5, ADR-019 §2.9), so they are never anchored either.

### 4.2 What the verifier libraries do

Both libraries do the same thing: TypeScript in `@levyrail/sdk`, and Python behind
`levyrail[verify]` (ADR-018 §6).

**`verifyAnchorProof(jws, anchor)` is off-line.** It needs no network and checks, in this order:

1. the schema;
2. that `0 ≤ leaf_index < tree_size`;
3. that `path` has exactly the length RFC 9162 gives for that index and size;
4. that the leaf hash computed from `jws` and `path` gives `root` (RFC 9162 §2.1.3.2);
5. that the JWS's `kid` and `receipt_version` match the entry's labels.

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
    never uses a URL from the anchor.
  - It compares the transaction with `expectedAnchorAddress`, which is **required**, as
    `expectedIssuer` is in ADR-018 §6. Levyrail publishes its addresses (§5.4), and the caller
    chooses to trust them.
- **It checks four things:**
  1. the transaction exists on the named chain and is final (Base: the `finalized` tag; Solana:
     `finalized` commitment);
  2. it was sent by the expected address;
  3. its data is exactly the anchor record of §5.1 for this `period`, `tree_size` and `root`;
  4. the transaction succeeded: on Base, `status` `0x1`; on Solana, `meta.err` is `null`.

  "Sent by" and "data" are checked by chain:
  - **Base:** `from` is the address, `to` equals `from`, `value` is 0, and `input` is the record.
  - **Solana:** the fee payer (the first signer) is the address. The memo instruction's program id
    is exactly Memo v2, `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`, and it is the only
    instruction apart from compute-budget ones.

- **Results:**

  | Result         | Meaning                          |
  | -------------- | -------------------------------- |
  | `anchored`     | Returned with the block's time   |
  | `not_found`    | The transaction cannot be found  |
  | `not_final`    | The transaction is not final yet |
  | `wrong_sender` | Sent by another address          |
  | `wrong_data`   | The data does not match          |
  | `failed_tx`    | The transaction did not succeed  |
  | `source_error` | The RPC did not answer usably    |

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

### 4.3 What anchoring proves, and what it does not

**It proves** that the JWS existed no later than the anchoring block's time on that chain, and
that Levyrail has not changed it since, because any change gives another leaf.

**This gives the verifiers one more result (amends ADR-018 §6 and §7).**

- **When it applies.** The JWS's key is revoked, and `checkAnchorOnChain` passed on the reader's
  own RPC with the reader's `expectedAnchorAddress` for an anchor of these payload bytes, in a
  block older than the key's `revoked_at` in the JWKS. The result is then
  `key_revoked_anchored_before`.
- **The text:** "Signed with a key Levyrail later revoked; this receipt was anchored on <chain> on
  <date>, before the revocation."
- **Without the on-chain check**, the result stays `key_revoked`. `chains[]` from the receipt alone
  never gives it.
- **Its place in ADR-018 §6's order:** `valid` > `valid_key_retired` >
  `key_revoked_anchored_before` > `key_revoked` > ….
- It is never shown as `valid`. It never overrides `invalid_signature`, `malformed` or
  `wrong_issuer`.
- **What it does not say.** The revocation date comes from Levyrail's own JWKS. A key revoked as
  `compromised` may have leaked before `revoked_at`. The result says only that the anchor is older
  than `revoked_at`, never when the leak happened. The spec document says so, and the reader
  decides what weight it has.

**It does not prove** five things:

- that the receipt is true: as ADR-018a §3.2, it attests what Levyrail recorded;
- that the action happened at that time: only that the receipt existed by then;
- that a receipt was not left out. A reader cannot see receipts missing from a batch;
- anything about a receipt not yet anchored;
- anything if the reader trusts the wrong anchor address.

**Wording** (English; the UI translates):

| Case       | Text                                                                    |
| ---------- | ----------------------------------------------------------------------- |
| `anchored` | "Anchored on Base on 17 Dec 2026" (and "on Solana" when anchored there) |
| `pending`  | "Anchoring on <chain>: in progress"                                     |
| `unknown`  | "Anchoring on <chain>: held for review"                                 |
| `[]`       | "Not anchored yet"                                                      |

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
  - **Production refuses a test network**, and staging refuses a mainnet. The check runs at
    start-up against the issuer: an origin of `api.levyrail.com` counts as production. A refused
    configuration turns anchoring off, with a log line and a `/ready` detail; it never falls back
    to another network.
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
   (items 5 and 6). Only then does it fetch what the transaction needs: the nonce on Base, and on
   Solana a fresh `finalized` blockhash. A deferral therefore never burns a blockhash. It then
   builds and signs the transaction locally. In one transaction it then records:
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
     height on both sources, and neither source knows the signature. The transaction can then
     never land, so the outcome is known: `expired`. With one usable source the state stays as it
     is and the read is repeated. A **new** attempt, with a new blockhash, is
     allowed, because this is not a resend of an unknown outcome.
   - **Base, nonce used by something else:** both sources show the address's nonce at `finalized`
     above the recorded nonce, and none of the attempt's recorded hashes is in a block. The
     transaction can never land, so the outcome is known: `failed`, reason `nonce_consumed`, with
     an alert, since only the anchor key can use that nonce. A new attempt is allowed.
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
     - While a Base anchor is `unknown`, later Base sends wait. The next nonce would otherwise
       queue behind it. Their batches stay `pending` on Base, and Solana is not affected.
   - **Base, included but reverted** (`status` `0x0`, e.g. out of gas): `failed`, a known outcome.
     A new attempt with a new nonce is allowed.
5. **Balance.** Before sending, `anchor_send` reads the wallet's balance. If it is below the
   configured floor (`LEVYRAIL_ANCHOR_MIN_BALANCE_<CHAIN>`, in the chain's smallest unit, parsed as
   `bigint`), it does not send:
   - the chain's state stays `pending` with reason `insufficient_funds`;
   - an alert `anchor_wallet_low` is raised;
   - the job is deferred by 6 hours;
   - Đức tops up the wallet by hand (C2's runbook).

   No amount is a JS `number` (rule 1).

6. **Fees.** The worker sets fee limits from the environment (Base: max fee per gas; Solana: a
   compute-unit price and limit). On Base the L1 data fee is charged on top of the L2 gas and is
   not in `eth_estimateGas`. The 44-byte record keeps it small, and the balance floor of item 5
   covers it. A send whose estimated fee is above the cap is not made, and is
   alerted the same way. Expected cost is a few cents a day on each chain. The runbook gives the
   current figure, read before go-live, never a figure from this ADR.

**The write port `anchor_send` is not `chain_read`.** It is a separate port, used by these jobs
only. It sends the anchor wallet's own signed transactions, and nothing else.

- **Base:**
  - writes with `eth_sendRawTransaction`;
  - reads with `eth_chainId`, `eth_getTransactionCount` (`pending` and `finalized`),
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

`chain_read` (ADR-019 §2.7) gains `eth_getTransactionByHash` for EVM, and `getSignatureStatuses`
and `getBlockHeight` for Solana. All three are reads; the methods it refuses stay refused.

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

## 6. Database (a `need-migration` for C1)

The exact shape is C1's. This is what the rest of this ADR relies on.

**An exception to rule 2's RLS, stated.** `receipt_anchor_batches`, `receipt_anchor_attempts` and
`receipt_anchor_events` are global tables. They have no tenant column, and they hold only hashes,
counts and Levyrail's own transactions.

- They get RLS on with no tenant policy. The policies are written out below.
- The tenant two-tenant test covers `receipt_anchor_leaves`, the only table with tenant rows.

**`receipt_anchor_batches`** is global: no `org_id`, since the batch mixes tenants and holds only
hashes and a count. It has one row per `period` (unique), with `cut_at`, `tree_size`, `root` (32
bytes), `built_at` and the build job.

- Every runtime role may read it; only the owner function writes it.
- It is append-only.

**`receipt_anchor_leaves`** is a tenant table: `org_id`, row-level security, and a same-tenant check
against `receipt_signatures` and `actions`. It has one row per signature (unique `signature_id`),
with `batch_id`, `leaf_index`, `leaf_hash` and `path` (concatenated 32-byte hashes, length checked
against `tree_size` and `leaf_index`).

- It is append-only.
- **A tenant reads only its own rows.** The siblings in its path are hashes, which reveal nothing
  of other tenants (§2.1).
- **Erasure** (ADR-018a §2.8) deletes the org's rows, **before** its `receipt_signatures` rows,
  in the same erasure pass.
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
| `made_by`                 | `worker`, or the person (ops)     |

- No runtime role reads it. Only the worker's owner functions and the ops script do.
- It is append-only, except that `sent_at` is set once.

**`receipt_anchor_events`** records the batch's `built` event (its `chain` is `null`), then the
state of each `(batch, chain)`. Only the worker's functions write it. The API reads it only
through the receipt function that builds `anchors[]`.

- **It is append-only.** Each change of state commits with its event and its next job in one
  transaction (rule 3).
- **States:** `pending`, `sent`, `anchored`, `expired`, `failed` and `unknown`. Reasons include
  `insufficient_funds`, `fee_cap`, `sources_disagree`, `not_found`, `nonce_consumed`,
  `manual_rebroadcast` and `manual_replacement`.
- **When a state is `anchored`,** the evidence of the two reads is stored with it (rule 6): the
  block number and hash or slot, the block time, the source labels, and the time read. It holds
  no URL and no key.

**Functions** are owner functions. `EXECUTE` is granted to `levyrail_worker` only, and the claim is
checked as in ADR-018a §2.4.

- **`anchor_batch_input(job, claim, cut_at)`** is a plain read. It returns the oldest eligible
  signatures by `(signed_at, id)`, at most 2^20 (§2.3), with their `kid`, payload and signature.
  Eligible means: `signed_at` before `cut_at`, no leaf row yet, and the org not erased.
- **`record_anchor_batch(job, claim, period, cut_at, tree_size, root, leaves[])`** takes an advisory
  lock on the period, then checks four things:
  1. no batch exists for the period;
  2. each leaf's signature is still eligible, under the erasure gate as in ADR-018a §2.8;
  3. each leaf hash, recomputed from the stored JWS parts, matches;
  4. each path reaches `root` with `sha256()`.

  Only then does it insert the batch, the leaves and the `built` event, and enqueue the sends. A
  failed check is refused (`anchor_batch_mismatch`) and stores nothing (§3). Rebuilding the JWS
  needs its header bytes: the fixed JCS header of the `kid` (ADR-018 §4), base64url-encoded in SQL.
  C1 may store it per `kid` instead.

- **`record_anchor_attempt`**, **`record_anchor_state`** and the ops function
  **`record_anchor_manual(batch, chain, action, person)`** cover the rest.

Jobs `anchor_build`, `anchor_send` and `anchor_check` follow the one-queued-per-key pattern of
ADR-018a §2.5. Their key is the batch and chain, not an action or an org.

- Today's `jobs` table is keyed by org and action. C1 chooses, in the migration PR, between a
  separate global queue (proposed) and nullable `org_id` and `action_id` for these three kinds.
- Either way, no API role can see, cancel or enqueue them.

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
- **Sorting leaves by `signed_at`.** That ties the proof to database clock ties. Sorting by leaf
  hash is stable.
- **Automatic rebroadcast of an unknown Base send.** Rule 5. A person decides (§5.3).

## 8. Residual risks (for the audit of 23/12, docs/audit/scope.md §4)

1. **The worker holds the anchor keys** and makes other external calls, as with the receipt key
   (ADR-018a §3.1). The harm is bounded by the float (§5.4).
2. **Left-out receipts.** Levyrail could leave a receipt out of a batch, and a reader cannot see
   that. The proof shows inclusion, never completeness.
3. **Two colluding RPC providers** could make the worker record a false `anchored`. A reader who
   checks on their own RPC or an explorer is not affected.
4. **Daily volume is public, by bucket** (§2.3). At debut scale the bucket comes close to the
   largest tenant's volume.
5. **An erased org's leaf hashes stay in other orgs' paths and in the root.** They reveal nothing
   without the JWS, as with ADR-018a §3.3.

## 9. Tests

1. **Merkle, both libraries.**
   - the transparency-dev reference vectors (§2.2);
   - every index of trees of size 1 to 65;
   - a wrong path length, an index out of range, a swapped sibling and a leaf with the `0x01`
     prefix each give the expected result.
2. **Shared vectors** (`tests/contract/fixtures/receipt-anchors/`). Each has a JWS, an anchor entry
   and an expected result, for `included`, `not_included`, `label_mismatch` and `malformed`. One
   file is used by both libraries.
3. **Anchor record.** The 44-byte EVM data and the Solana memo are built from a known batch and
   compared with fixed bytes. `checkAnchorOnChain` against a fake RPC gives each of its results.
4. **Database (C1)**, with two tenants and two sites:
   - **Membership.** A signature committed after the build joins the next batch, and no signature
     is in two batches. An org erased between the input read and the record makes the record fail
     with nothing stored, and the retry succeeds without it.
   - **Padding.** `tree_size` is a power of two, at least 16, and dummy leaves have no rows.
   - **The database's check.** `record_anchor_batch` refuses a wrong path, a wrong root, a missing
     leaf and an extra leaf.
   - **Tenant isolation.** Org B never reads org A's leaves or paths, and erasure deletes org A's
     leaves and keeps the batch.
   - **Rule 3.** Each state change commits with its event and job.
5. **Rule 5 (C1, worker with fake chains).**
   - A lost answer after sending is never resent automatically.
   - Base `unknown` after 24 hours waits for a person, and later Base sends wait behind it.
   - A Solana send past `lastValidBlockHeight` that neither source knows becomes `expired`, and
     then exactly one new attempt is made.
   - A reverted Base transaction becomes `failed`, then one new attempt is made.
   - A Base nonce used by something else becomes `failed` `nonce_consumed`, with an alert.
   - A manual replacement on the same nonce is reconciled across both hashes.
   - A failed Solana transaction (`meta.err` set) is never `anchored`.
   - A worker stopped between recording and sending: the 24 hours count from `recorded_at`.
   - `insufficient_funds` and `fee_cap` send nothing.
6. **Ports.**
   - `anchor_send` refuses every method outside its list, and any transaction that is not an
     anchor record (a transfer, another recipient, another program).
   - `chain_read` still refuses every write.
   - Production refuses a test network, and staging refuses a mainnet.
7. **Receipts.**
   - `anchors[]` shows only the action's own entries, on both receipts.
   - `[]` before the build, and for sandbox or test-network actions.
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
