# ADR-019 — x402 payments verified on chain

- Status: **Proposed** (before the debut, coordinator 7651788057)
- Date: 2026-12-12
- Ticket: x402 on-chain verification · hard rules 1, 2, 5, 6, 10 and 16
- Amends: ADR-009 §2.3 (an `x402.payment` gets a planned check; its evidence level can be
  `verified`), §2.6 (the report's `transaction` is now read) and §2.7 (the receipt can read
  `VERIFIED`; "nothing in this block can make a receipt read `VERIFIED`" no longer holds once the
  check of §2 passes)
- Agreed before this ADR: interface #278 7652914581 (C3); C4's core review 7652946352 (points 1–4
  and three smaller points); C1's database shape 7653466900; C2's environment points 7653264312
- Owner of the code that follows: the spec, the contract, the adapter and its fakes are C3's; the
  networks list, `chain_payment_claims`, the nonce column, the re-check job and the worker registry
  are C1's; `render.yaml`, the runbook and the staging wallet are C2's; the receipt UI is C8's;
  attack tests are Codex's

## 1. Context

An agent asks Levyrail before it pays with x402, a person approves, the agent pays and reports the
transaction (ADR-009). Today that report is the agent's word: the receipt says `self_reported` and
`NOT_CHECKED`. A payment on a public chain can be read by anyone, so Levyrail can check it at the
source, as it checks a WordPress post or a Stripe refund. The founder wants this before the debut
(Base first, then Solana), with the verifier open like the receipt verifier.

Levyrail still holds no key and no funds and sends nothing (rule 10). Reading the chain is read
only.

## 2. Decision: the check `chain_payment`

### 2.1 What is compared

`x402.payment` declares one planned check, `chain_payment`. The worker runs it after a `succeeded`
report, reading the report's `x402.transaction` (ADR-009 §2.6). Every comparison is against the
**approved snapshot**, never the report (C4):

| Field   | Must equal                                                                                                                  |
| ------- | --------------------------------------------------------------------------------------------------------------------------- |
| network | the approved `network` (CAIP-2); the RPC's chain id must equal it too (§2.5)                                                |
| asset   | the approved `asset` (the token contract on EVM)                                                                            |
| payer   | the approved `wallet`                                                                                                       |
| payee   | the approved `pay_to`                                                                                                       |
| amount  | the approved `amount`, exactly, as `bigint` base units (rule 1; never `number`; 6 decimals are not taken to be micro-units) |
| binding | the action's payment nonce (§2.3)                                                                                           |
| time    | the block's time is after the execution token was issued (§2.4)                                                             |

### 2.2 The result (rule 6: fail closed)

- **`pass`**: the transaction is found on every configured source (§2.6), succeeded, is final
  (§2.4), holds **exactly one** transfer of the asset from payer to payee, that transfer is
  **bound** to this action (§2.3), and every field of §2.1 matches.
- **`fail`**: the transaction is final and failed (`status` `0`); or it is final and a field of
  §2.1 differs (the evidence lists which); or its block is before the token (an old payment
  replayed); or the transfer is bound to another action's nonce (`nonce_mismatch`).
- **`unknown`**: not found yet; not final yet (`pending_finality`); the sources disagree or one is
  unreachable or unusable; more than one transfer matches; the block time is within 5 seconds of
  the token's time; the transfer is not bound (`unbound_transfer`); the transfer is already claimed
  by another action (`already_claimed`, §2.3); the 24-hour limit passed (`finality_timeout`, §2.4).

The verdict follows the existing rules (0106): `FAILED` if a check fails, `VERIFIED` only if every
planned check passes, otherwise `UNKNOWN`.

### 2.3 Binding a payment to its action (C4 point 1)

A payer check alone proves only that the transaction's `from` equals the wallet the org named, not
that the org controls it. Org A could name org B's wallet and payee, report B's public transaction
first, and turn B's honest payment into a false `FAILED`. So a payment must prove **which action it
pays for**:

- **The payment nonce.** When the execution token of an `x402.payment` is issued, the database
  draws a random 32-byte nonce, stores it with the action (C1), and the token response returns it as
  `x402.nonce` (0x and 64 hex; C3's contract, an additive field). It is not secret and not derived
  from the token.
- **EIP-3009 on Base** (the x402 `exact` scheme): the agent uses that value as the `nonce` of its
  `TransferWithAuthorization`. USDC then emits `AuthorizationUsed(authorizer, nonce)` in the same
  transaction, which the check reads. Equal to the action's nonce and `authorizer` = payer: the
  transfer is **bound**. Another value: `fail` `nonce_mismatch`.
- `@levyrail/sdk` and `@levyrail/mcp-server` set the nonce for the agent (C3). An x402 client that
  picks its own random nonce still pays, but its receipt stays `UNKNOWN` (`unbound_transfer`), never
  `VERIFIED` and never `FAILED`; the integration guide says how to pass the nonce.
- **Unbound transfers are never proof in v1.** A transfer with no `AuthorizationUsed` log (a plain
  ERC-20 `transfer`, a third-party payer) is `unknown` `unbound_transfer`, whoever claims it first.
- **The global claim** (C1 7653466900): `chain_payment_claims`, primary key
  `(chain_id, tx_ref, log_index)`, with `org_id`, `action_id`, `bound`, `claimed_at`; written only
  inside `record_verification`, in the transaction of the check row, under a lock on the key. One
  transfer verifies at most one action in all of Levyrail. A second claim of a **bound** transfer is
  `fail` `nonce_mismatch` (its nonce cannot match); of an unbound one, `unknown` `already_claimed`.
  A second claimant learns only "already claimed", never the other org or action (rule 2).
- **Erasure:** a claim row of an erased org is kept with `org_id` and `action_id` set to null, so the
  transfer cannot be claimed again after the erasure. A transaction hash is public chain data; with
  no org it links to nothing of Levyrail's. C4 gates this choice.

### 2.4 Final, time and re-checks

- **Final is the chain's own finality, not a count Levyrail picks.** Base: the transaction's block
  number is at or below that of `eth_getBlockByNumber("finalized")`, read from the same sources. A
  source that does not answer the `finalized` tag is unusable for this check. Until final:
  `unknown` `pending_finality`.
- **Time:** the block's timestamp must be after the execution token's `issued_at` (the database
  clock). No skew is allowed in Levyrail's favour; when the two are within 5 seconds of each other
  the result is `unknown`, never `pass`.
- **Re-check** (C1 7653466900): a `chain_payment` row with `pending_finality` (or not found yet, or
  a source unreachable) queues a new `verify` job in the same transaction, `run_after` from 1 minute
  doubling, at most 1 hour between tries, until 24 hours after the first read. The last one writes
  `finality_timeout`; the verdict stays `UNKNOWN` and the action is listed for manual review.
- Each conclusion that changes the verification is an event, so a new receipt version and a new
  signature follow (ADR-018a §2.5).
- **Unknown outcome of a read** (rule 5) is harmless: every call is a read, so a re-check simply
  reads again.

### 2.5 The read port `chain_read` (read only, a narrow exception)

JSON-RPC uses `POST`, so the GET-only connector port does not fit. A separate port `chain_read`:

- posts only to the configured RPC origins (§2.6), never follows a redirect, and refuses any other
  origin;
- sends only these methods: `eth_chainId`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`,
  `eth_getBlockByNumber` (Solana's list is in §3). Nothing that writes, signs or sends, ever
  (`eth_sendRawTransaction`, `eth_sendTransaction`, `eth_sign`); a test refuses every method outside
  the list;
- asks `eth_chainId` of each source at start and before each check; a chain id other than the
  approved network's makes that source unusable, so data from another chain is never read as this
  one;
- applies the limits of `bounded-http` (time, size, no redirect) and parses numbers only as
  `bigint` from hex strings.

### 2.6 Sources (C4 points 3 and 7, C2 7653264312)

- **`pass` needs two independent sources** that agree on the block hash and on the transfer. With
  one usable source the best result is `unknown`. The evidence names each source by a label (`cdp`,
  `public`), never by URL.
- **Origins come only from the worker's environment** (rule 16): never from a tenant's
  configuration, the snapshot or the report. Each source is one `sync: false` variable on the
  **worker only**: `LEVYRAIL_CHAIN_RPC_BASE_1`, `LEVYRAIL_CHAIN_RPC_BASE_2` (Base and Base Sepolia
  each get their own pair: `LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1`, `_2`), later `_SOLANA_1`, `_2` and
  `_SOLANA_DEVNET_1`, `_2`. Each value is `<label>|<https URL>`.
- **The URL is a secret** (CDP's endpoint carries its key in the path). The config loader redacts
  it: never in a log line, an error, `/ready`, a job payload or the evidence; a test for each path.
  `https` only; a bad value makes that source unusable with a log line that names the label, never
  a crash. The variables are optional: without them `chain_payment` stays `unknown`.
- **Coinbase Developer Platform:** one Base source is CDP's Node RPC endpoint (free allowance,
  rate-limited; a payment method on file is required by CDP). Its support of the `finalized` tag is
  checked before code; without it, CDP cannot be a source (§2.4). The other is a public endpoint of
  another operator. The x402 guide also documents CDP's hosted facilitator as the tested default
  for a Levyrail demo; an AgentKit action provider that asks Levyrail before paying is after the
  debut.

### 2.7 Evidence (private)

One `verification_results` row (0106) with: chain (CAIP-2), tx hash, block number and hash, log
index, payer, payee, asset, amount (decimal string), the binding nonce and whether it matched,
finality (`final`, `pending_finality`, `finality_timeout`), the source labels, the reason code of
an `unknown` or `fail`, and the time read. No URL, no key. The claim key of §2.3 is
`(chain, tx hash, log index)` of the `AuthorizationUsed` log's transfer.

### 2.8 What a person sees, and the public receipt (C4 point 4)

- Private receipt: the check with its evidence; a test network's receipt reads "test network"
  (`is_test` of the closed list), and a `VERIFIED` on it is never shown as real money.
- `finality_timeout`: "Not confirmed on chain within 24 h: held for review". `unbound_transfer`:
  "Payment not linked to this action (the payment did not use Levyrail's nonce)".
- **Public receipt:** `chain_payment` counts as a public check for eligibility (spec §6.6), on two
  conditions: the public receipt and the signed payload (ADR-018 §2, labels only) carry **no**
  transaction hash, address, amount or block, which stay in the private evidence (a hash would link
  the org's wallet and its whole history to the org); and a test-network action reads "test
  network" on the public receipt too. This adds to what §6.6 makes public, so the spec PR lists it
  (rule 8).
- Wording: "Payment confirmed on chain" only for `pass`; never "verified" for anything else (rule
  6); nothing that reads as a payment guarantee, custody or compliance (rule 10).

## 3. Solana (after Base; decided before its code)

Solana joins the closed list (mainnet and devnet, USDC) only with a short amendment of this ADR,
which fixes:

- **Transfers from instructions, not balances** (C4 point 2): `transfer` and `transferChecked` of
  the USDC mint, inner instructions included, source and destination token accounts resolved to
  their owners; "exactly one matching transfer" means the same as on Base. Net pre/post balances
  are not used: they hide a pay-and-refund in one transaction.
- **Final:** `getTransaction` at commitment `finalized`. Methods: `getTransaction`,
  `getGenesisHash` (the network check), and nothing else.
- **Binding:** a Memo instruction carrying the action's nonce, if the x402 SVM `exact` scheme
  allows it; otherwise another binding, or Solana receipts stay at most `UNKNOWN`
  (`unbound_transfer`). This is checked against the scheme before the amendment.

## 4. Rejected

- **Trusting the facilitator's settle response:** it is the payer's side's word, not an
  independent read (rule 6).
- **A fixed confirmation count:** it is a guess; the chain's `finalized` tag is the chain's own
  answer.
- **One RPC source:** a lying or broken provider would turn into a false `VERIFIED`.
- **Net balance deltas** (Solana): see §3.
- **First claimant wins for unbound transfers:** it lets an org grief another (C4 point 1).
- **Deleting claims on erasure:** the transfer could then verify a new action.

## 5. Tests

1. Adapter, on recorded fakes (`packages/connectors-verified/test/support/`): each `pass`, `fail`
   and `unknown` case of §2.2; exactly one matching transfer (two → `unknown`); a transfer of
   another token, to another payee, from another payer, of one unit more or less; status `0`; not
   final; the finalized tag unsupported; the 5-second rule; the chain id of another network; the two
   sources disagreeing on the block hash or the transfer; one source only.
2. Port: every method outside §2.5 refused; another origin, a redirect, `http`, an oversize answer
   refused; the URL never in a log, error, `/ready`, a job payload or evidence.
3. Binding and claims (two orgs, two sites): org A claims org B's bound transfer first → A `fail`
   `nonce_mismatch`, B `pass`; an unbound transfer → `unknown` for both; the same transfer for two
   actions of one org; a claim after erasure refused; nothing of the other org in any answer.
4. Re-check: `pending_finality` queues one job; backoff; `finality_timeout` after 24 h; each change
   is a new receipt version.
5. Codex (attacks): a fake transaction; another chain; wrong payee; replay within and across orgs;
   "org A claims org B's transfer first"; not final; a reorg before finality; a lying RPC; a
   redirect to another origin.

## 6. Plan (each PR is `core`; C4 is the gate)

1. Spec and contract (C3): `chain_payment`, its evidence, `x402.nonce` on the token response, the
   receipt texts, the public-check rule of §2.8 — all `planned`.
2. Database (C1): the nonce column, `chain_payment_claims`, the re-check job, the networks list.
3. Adapter and `chain_read` port with fakes (C3); worker registry (C1); environment and runbook
   (C2).
4. The SDK and MCP server pass the nonce (C3); the receipt UI (C8).
5. Solana: the amendment of §3, then the same steps.

Code starts after the reset of 16/12 14:00, after the queue already agreed (ADR-017, ADR-017a,
signing).
