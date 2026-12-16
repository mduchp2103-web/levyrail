# ADR-019 — x402 payments verified on chain

- Status: **Accepted**, as amended by ADR-019a §3a (C4 7737709509; before the debut, coordinator
  7651788057). Where ADR-019a §3a differs from a sentence here, ADR-019a §3a wins.
- Date: 2026-12-12
- Ticket: x402 on-chain verification · hard rules 1, 2, 3, 5, 6, 10 and 16
- Amends:
  - ADR-009 §2.3 (an `x402.payment` gets a planned check; its evidence level can be `verified`),
    §2.6 (the report's `transaction` is now read) and §2.7 (the receipt can read `VERIFIED`; "nothing
    in this block can make a receipt read `VERIFIED`" no longer holds once the check of §2 passes);
  - ADR-015 §2.1 (`record_verification` may queue a re-check and may record an unchanged result
    without an event, §2.5);
  - ADR-018a §2.5 (a test-network `x402.payment` is not signed, like a sandbox action, §2.9).
  - ADR-016 §2.2 (a test-network `x402.payment` counts like a sandbox action in the verified rate,
    §2.9).
- Agreed before this ADR: interface #278 7652914581 (C3); C4's core review 7652946352 (points 1–4
  and three smaller points); C1's database shape 7653466900; C2's environment points 7653264312.
  The global claim table of 7653466900 is replaced by the per-action nonce of §2.3 (why: §2.3).
- Owner of the code that follows: the spec, the contract, the adapter and its fakes are C3's; the
  networks list, the nonce column, the changes to `record_verification` and the worker registry are
  C1's; `render.yaml`, the runbook and the staging wallet are C2's; the receipt UI is C8's; attack
  tests are Codex's

## 1. Context

An agent asks Levyrail before it pays with x402, a person approves, the agent pays and reports the
transaction (ADR-009). Today that report is the agent's word: the receipt says `self_reported` and
`NOT_CHECKED`. A payment on a public chain can be read by anyone, so Levyrail can check it at the
source, as it checks a WordPress post or a Stripe refund. The founder wants this before the debut,
Base first, then Solana.

Levyrail still holds no key and no funds and sends nothing (rule 10). Reading the chain is read
only.

## 2. Decision: the check `chain_payment` (Base)

### 2.1 What is compared

`x402.payment` declares one planned check, `chain_payment`. The worker runs it after a `succeeded`
report, reading the report's `x402.transaction` (ADR-009 §2.6). Every comparison is against the
**approved snapshot** and the action's stored nonce, never the report (C4):

| Field   | Must equal                                                                                         |
| ------- | -------------------------------------------------------------------------------------------------- |
| network | the approved `network` (CAIP-2); each source's chain id must equal it (§2.6)                       |
| asset   | the approved `asset`: both logs of §2.3 are emitted by exactly this address (USDC's proxy address) |
| binding | the action's payment nonce (§2.3)                                                                  |
| payer   | the approved `wallet` = the `AuthorizationUsed` authorizer = the `Transfer` `from`                 |
| payee   | the approved `pay_to` = the `Transfer` `to`                                                        |
| amount  | the approved `amount`, exactly, as `bigint` base units (rule 1; 6 decimals are not micro-units)    |

The payer is the authorizer, **not** the transaction's `from`: in the x402 `exact` scheme a
facilitator sends the transaction. A contract wallet (ERC-1271) is accepted when it is the
authorizer, since USDC accepts its signature and the address is the same. The block time is
checked too (§2.4), as defence in depth only.

### 2.2 The result (rule 6: fail closed)

- **`pass`**: the transaction is final (§2.4) and canonical on two independent sources (§2.6),
  succeeded (`status` `1`), and holds exactly one **bound** transfer (§2.3) whose every field of
  §2.1 matches, and no transfer of the asset from payee back to payer.
- **`fail`**, only when the reported transaction is final and shows the claim is false:
  - the transaction failed (`status` `0`);
  - a bound transfer (its nonce is this action's) differs in a field of §2.1: payer (authorizer),
    payee or amount (the evidence lists which).
- **`unknown`**, with a reason code; **terminal** ones end the check, the others are re-checked
  (§2.5):
  - terminal: `unbound_transfer` (no `AuthorizationUsed` of the asset with this action's nonce:
    a client that chose its own nonce, a plain `transfer`, Permit2, a third-party payer);
    `multiple_matches`; `refund_in_transaction`; `clock_anomaly` (§2.4); `no_sources` (§2.6);
    `not_found` after one hour; `recheck_limit` (§2.5); `finality_timeout` (24 hours, §2.5);
  - re-checked: `pending_finality`; `source_unreachable`; `sources_disagree`; `source_unusable`;
    `not_found` within the first hour.

A transfer bound to **another** nonce is `unbound_transfer`, not `fail`: the check cannot tell an
honest client's own random nonce from another action's without reading other tenants' data
(rule 2). The verdict follows the existing rules (0106): `FAILED` if a check fails, `VERIFIED` only
if every planned check passes, otherwise `UNKNOWN`.

### 2.3 Binding a payment to its action (C4 point 1)

A payer check alone proves only that the authorizer equals the wallet the org named, not that the
org controls it. Org A could name org B's wallet and payee and report B's public transaction. So a
payment must prove **which action it pays for**:

- **The payment nonce.** Only for `x402.payment` actions. Drawn **once per action**, the first time
  its execution token is issued, in the token-issue transaction under the action row lock
  (`payment_nonce = coalesce(payment_nonce, gen_random_bytes(32))`, with `payment_nonce_at` set
  the same way, so two concurrent issues return the same value; C1 7656565622):
  32 bytes from `gen_random_bytes`, stored with the action under a global `UNIQUE` index (C1).
  Every token response for the action, including a replay with the same `Idempotency-Key` (ADR-007
  §2.3), returns the same value as `x402.nonce` (0x and 64 hex; C3's contract, an additive field).
  It is not secret: knowing it lets nobody pay from another's wallet.
- **The EIP-3009 path of the x402 `exact` scheme** on Base: the agent uses that value as the `nonce`
  of its `TransferWithAuthorization` (or `ReceiveWithAuthorization`). USDC (FiatToken v2) emits
  `AuthorizationUsed(authorizer, nonce)` and then, at the next log index, `Transfer(from, to,
value)`, both from the token's proxy address. The check pairs a `Transfer` only with the
  `AuthorizationUsed` at log index − 1, both emitted by exactly the approved asset address; logs of
  any other address are ignored, so an event forged by another contract binds nothing.
- `@levyrail/sdk` and `@levyrail/mcp-server` set the nonce for the agent (C3). Any other client still
  pays; its receipt stays `UNKNOWN` (`unbound_transfer`), never `VERIFIED` and never `FAILED`. The
  Levyrail x402 integration guide shows how to pass the nonce.
- **Why no claim table** (a change from C1's 7653466900): the nonce is unique across Levyrail and
  drawn by Levyrail, so a bound transfer can pass for one action only. A second action, in any org,
  sees another nonce and gets `unbound_transfer`, the same answer as for any foreign transfer: no
  claimant learns that another org reported it (rule 2), and nobody can grief an honest payment by
  reporting it first. The per-org evidence key of 0106 (`provider` `base`, `object_id` = chain id,
  tx hash and the `Transfer`'s log index) stays as defence in depth.

### 2.4 Final, canonical, and time

- **Final is the chain's own finality, not a count Levyrail picks.** On each source: the receipt's
  block number is at or below that of `eth_getBlockByNumber("finalized", false)`, **and**
  `eth_getBlockByNumber(receipt.blockNumber, false).hash` equals `receipt.blockHash` (a receipt from
  a block that was reorged out is refused as `sources_disagree`; amended by ADR-019a §3a.10: that
  source is `unusable`, so `source_unusable`, re-checked). A source that does not answer the
  `finalized` tag is `source_unusable`.
- **Time:** the block's `timestamp` (from that block read) must be after the moment the action's
  nonce was drawn (`payment_nonce_at`, the database clock). With a matching nonce an earlier block
  is impossible, so the check only catches clock or source errors: a block time **more than 60
  seconds earlier** than `payment_nonce_at` is `unknown` `clock_anomaly`, never `fail` and never
  `pass`. Anything later, also within seconds (Base makes a block every 2 seconds and an agent pays
  right after its token), can `pass`; the 60 seconds allow for block timestamps that lag and a
  database clock that drifts (C4 S1 7658436836).

### 2.5 Re-checks (C1 7653466900; amends ADR-015 §2.1)

- `record_verification` gains three things, in its one transaction (rule 3):
  - when the `chain_payment` result is `unknown` with a re-checked reason (§2.2), it queues the next
    `verify` job with `run_after`: from 1 minute, doubling, at most 1 hour between tries, until 24
    hours after the first read; the read at or after that limit records `finality_timeout`;
  - when the verdict it would write equals the action's current verification status (an
    `UNKNOWN` read again as `UNKNOWN`), it stores the result row and ends the job **without** a
    new event. So a receipt gets a new version (and a new signature, ADR-018a §2.5) only when the
    verdict changes: at most two versions per payment from this check. The signed `checks[]`
    (ADR-018 §2) are those cited by the latest verification event, so a row written without an
    event never changes the signed payload, and a deferred signing job is not refused as drift;
  - it applies the per-org evidence key of 0106 (today only for `connector_read`) to a
    `chain_payment` `pass` too: `provider` `base`, `object_id` = chain id + tx hash + `Transfer`
    log index.
- **Order and limits** (C1 7656565622): the next `verify` job is inserted **after** `finish_job` ends
  the claimed one, in the same transaction (`jobs_one_open_per_action_kind`, 0013, is not deferred).
  The per-org limit below is counted under one advisory lock, so two verifiers cannot both take the
  last slot.
- **Cost limits** (C4 S2 7658436836, in C1's form 7658694971, agreed 7660359607):
  - **per org:** at most 20 open re-check jobs; above that the read ends as `unknown`
    `recheck_limit`, terminal, listed for manual review. This bounds the open jobs to 20 per org;
  - **in all:** a limit on **reads per minute**, applied when the worker claims `chain_payment`
    re-checks (`LEVYRAIL_CHAIN_RECHECKS_PER_MINUTE`, default about 8, i.e. 500 an hour spread
    evenly). Jobs above it stay queued with their `run_after`; nothing is ended, so one tenant's
    load never changes another tenant's result. The 24-hour `finality_timeout` still bounds each
    check.
- A hash that is not found within one hour ends
  as `not_found` (terminal). The report accepts any short ASCII id as `transaction` (ADR-009 §2.6),
  so a value that is not `0x` and 64 hex digits on an EVM network ends as `not_found` at once,
  without a read.
- Every terminal `unknown` and `finality_timeout` is listed for manual review. Every call is a read,
  so a lost answer is simply read again (rule 5).

### 2.6 Sources (C4 points 3 and 7; C2 7653264312)

- **`pass` needs two independent sources** that agree on the block hash, the finality and the
  transfer. With one usable source the best result is `unknown`.
- **Origins come only from the worker's environment** (rule 16), never from a tenant's
  configuration, the snapshot or the report. Each source is one `sync: false` variable on the
  **worker only**, value `<operator label>|<https URL>`: `LEVYRAIL_CHAIN_RPC_BASE_1`, `_BASE_2`,
  `_BASE_SEPOLIA_1`, `_BASE_SEPOLIA_2`, later `_SOLANA_1`, `_SOLANA_2`, `_SOLANA_DEVNET_1`,
  `_SOLANA_DEVNET_2`. The variables are optional: without two usable sources the check ends
  `unknown` `no_sources` at once, with no re-check.
- **Independence is enforced at load:** two sources of one network with the same label or the same
  host are refused (the second is `source_unusable`). The runbook (C2) names two different
  operators. Base's own public endpoint and CDP are both Coinbase's, so they are **not** a valid pair.
  Rate-limited public endpoints are for staging only.
- **The URL is a secret** (some providers put the key in the path). The config loader redacts it:
  never in a log line, an error, `/ready`, a job payload or the evidence, which name the label only;
  a test for each path. `https` only; a bad value makes that source unusable with a log line that
  names the label. The origin is trusted configuration, so its DNS answer is not filtered.
- **Residual trust:** two providers that collude, or are both compromised, can still produce a
  false `pass`. Stated for the audit of 23/12.
- **Coinbase Developer Platform:** one Base source may be CDP's Node RPC endpoint (per CDP's Node
  pricing page, read 12/12/2026: a free monthly allowance, then pay as you go), if it answers the
  `finalized` tag; checked before code, otherwise CDP is not a source. Levyrail's x402 integration
  guide also documents CDP's hosted facilitator as the tested setup for the demo; an AgentKit action
  provider that asks Levyrail before paying comes after the debut.

### 2.7 The read port `chain_read` (read only, a narrow exception)

JSON-RPC uses `POST`, so the GET-only connector port does not fit. A separate port `chain_read`:

- posts only to the configured origins of §2.6, never follows a redirect, refuses any other origin;
- sends only `eth_chainId`, `eth_getTransactionReceipt` and `eth_getBlockByNumber` (with `false`,
  no transaction bodies). Nothing that writes, signs or sends, ever (`eth_sendRawTransaction`,
  `eth_sendTransaction`, `eth_sign`); a test refuses every method outside the list;
- asks `eth_chainId` before each check; a chain id other than the approved network's makes that
  source `source_unusable`;
- applies the limits of `bounded-http` (time, size, no redirect) and parses quantities only as
  `bigint` from hex strings.

### 2.8 Evidence (private) and the wallet ledger

- One `verification_results` row (0106): chain (CAIP-2), tx hash, block number and hash, the
  `Transfer` log index, payer, payee, asset, amount (decimal string), the nonce and whether it
  matched, finality, the source labels, the reason code of an `unknown` or `fail`, the time read.
  No URL, no key.
- **A field `fail`** also records the anomaly alert `x402_report_mismatch` (ADR-009 §2.6) in the same
  transaction. The day and month counts of ADR-009 are **not** corrected by the check: a payment
  above its approval is shown as `FAILED` and alerted, and the ledger keeps what the report said.
  A stated limit, for a later ADR.

### 2.9 What a person sees, signing, and the public receipt (C4 point 4)

- Private receipt: the check with its evidence. Texts (C3's spec): `pass` "Payment confirmed on
  chain"; `unbound_transfer` "Payment not linked to this action (it did not use Levyrail's
  nonce)"; `finality_timeout` "Not confirmed on chain within 24 h: held for review"; other terminal
  `unknown` reasons "Could not confirm on chain: held for review". Never "verified" for anything but
  `pass` (rule 6); nothing that reads as a payment guarantee, custody or compliance (rule 10).
- **Test networks** (`testnet` of the closed list, e.g. Base Sepolia): the receipt reads "test
  network", and a `VERIFIED` is never shown as real money. A test-network `x402.payment` is **not
  signed** in v1 (amends ADR-018a §2.5: no job, like a sandbox action) and **not publishable**: the
  signed payload of ADR-018 v1 has no field that could say "test network", so a signed testnet
  receipt would look like a mainnet one. In the verified rate of ADR-016 a test-network action counts
  like a sandbox action (ADR-016 §2.2): left out of every class and of the score (C4 7660359607).
- **Public receipt (mainnet only):** a `chain_payment` row carries `address_class` `public` (ADR-015
  `p_checks`), so a `pass` counts for eligibility under spec §6.6. The public receipt and the signed
  payload carry **no** transaction hash, address, amount, block or reason code (the signed payload has
  the check name, result and time only, ADR-018 §2): those stay in the private
  evidence. This adds to what §6.6 makes public, so the spec PR lists it (rule 8).
- **Residual link, stated:** the public receipt still shows `target.host` (the paid resource's host)
  and the check's time, and the resource's `pay_to` is public in its 402 answer, so a reader may find
  the payer's transfer on chain. Publishing a receipt is the org's choice (§6.6), and the publish
  dialog says so for `x402.payment`.

## 3. Solana (decided in ADR-019a before its code)

The coordinator moved Solana to run in parallel with Base (7659876630) and added Base Builder Codes
(7662879375). **ADR-019a** follows this ADR this week with: the Solana part below in full, real
devnet and Sepolia test vectors for `pass`, `fail` and `unknown` on both chains, the split between
the shared part (the `chain_read` port, the nonce, the evidence, the re-check) and each chain's
part, and Builder Codes on Base. It fixes at least:

- **Transfers from instructions, not balances** (C4 point 2): `transfer` and `transferChecked` of
  the USDC mint, inner instructions included, source and destination token accounts resolved to
  their owners; "exactly one matching transfer" and "no refund in the transaction" mean the same as
  on Base. Net pre/post balances are not used: they hide a pay-and-refund in one transaction.
- **Final:** `getTransaction` at commitment `finalized`. Methods: `getTransaction` and
  `getGenesisHash` (the network check), nothing else.
- **Binding:** a Memo instruction carrying the action's nonce, if the x402 SVM `exact` scheme allows
  it; otherwise Solana receipts stay at most `UNKNOWN` (`unbound_transfer`). Checked against the
  scheme before the amendment.

## 4. Rejected

- **Trusting the facilitator's settle response:** the payer side's word, not an independent read
  (rule 6).
- **A fixed confirmation count:** a guess; `finalized` is the chain's own answer.
- **One RPC source:** a lying or broken provider would become a false `VERIFIED`.
- **A global claim table, first claimant wins:** it lets an org grief another's honest payment and
  tells a claimant that someone else reported a transaction (rule 2); the per-action nonce makes it
  unnecessary.
- **`fail` for a foreign nonce:** it cannot be told apart from an honest client's own nonce.
- **Signing test-network receipts:** they would read as mainnet ones (§2.9).
- **Net balance deltas** (Solana): see §3.

## 5. Tests

1. Adapter, on recorded fakes (`packages/connectors-verified/test/support/`), each case of §2.2:
   - `pass`; `status` `0` → `fail`; bound transfer with another payee, payer or one unit more or
     less → `fail`;
   - logs of the right shape from another contract → `unbound_transfer`; a client's own nonce →
     `unbound_transfer`; two bound transfers or two authorizations in one transaction →
     `multiple_matches`; a deploy-plus-pay transaction (ERC-6492) with one bound transfer → `pass`;
     a refund from payee to payer in the transaction → `refund_in_transaction`;
   - not final → `pending_finality`; a receipt whose block hash is not canonical →
     `sources_disagree` (amended by ADR-019a §3a.10: `source_unusable`); the finalized tag
     unsupported → `source_unusable`; another chain id; the two sources disagreeing; one source
     only; a block 1 second after the draw → `pass`, 120 seconds before → `clock_anomaly`.
2. Port: every method outside §2.7 refused; another origin, a redirect, `http`, an oversize answer
   refused; two sources with the same host or label refused; the URL never in a log, error,
   `/ready`, a job payload or evidence.
3. Database (two orgs, two sites): the nonce is drawn once, unique, and the same on a token replay;
   org A reports org B's bound transfer → A `unbound_transfer`, B `pass`, and A's answer holds
   nothing of B; one org's second action with the same transfer → `unbound_transfer`.
4. Re-check: a re-checked reason queues exactly one job in the same transaction; backoff; the
   per-org limit; org A fills the global read rate and org B's re-check stays queued and later
   passes, never `recheck_limit`; `finality_timeout` after 24 h; an unchanged `UNKNOWN` writes no event and no new
   signature; a change to `VERIFIED` writes one event and one new receipt version.
5. Test networks: a Base Sepolia action is neither signed nor publishable; its receipt reads "test
   network".
6. Codex (attacks): a fake transaction; another chain; wrong payee; replay within and across orgs;
   "org A reports org B's transfer first"; forged logs from another contract; not final; a reorg
   before finality; a lying RPC; a redirect to another origin.

## 6. Plan (each PR is `core`; C4 is the gate)

1. Spec and contract (C3): `chain_payment`, its evidence and reasons, `x402.nonce` on the token
   response, the receipt texts, the public-check rule of §2.9, all `planned`.
2. Database (C1): the nonce column and its index, the two changes to `record_verification`, the
   alert on a field `fail`, no signing job for test networks, the networks list.
3. Adapter and `chain_read` port with fakes (C3); worker registry (C1); environment and runbook
   (C2).
4. The SDK and MCP server pass the nonce (C3); the receipt UI (C8).
5. Solana: the amendment of §3, then the same steps.

Code starts after the reset of 16/12 14:00, after the queue already agreed (ADR-017, ADR-017a,
signing).
