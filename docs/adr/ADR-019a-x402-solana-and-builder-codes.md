# ADR-019a — x402 on chain: the shared part, Solana, test vectors and Base Builder Codes

- Status: **Accepted** with §3a (C4 7737709509: F1 blocking, F2–F7 and nits; coordinator
  7659876630 point 3 and 7662879375)
- Date: 2026-12-13
- Ticket: x402 on-chain verification · hard rules 1, 2, 6, 10 and 16
- Follows: **ADR-019** (#1321, the Base decision). Everything in ADR-019 holds for Solana unless
  this ADR says otherwise; "ADR-019 §n" refers to it.
- Amends:
  - ADR-009 §2.3 and §2.6, and the wallet-limit rules of ADR-009 §2.4: addresses, assets and the
    closed list per network (§3.1; C1's list, adapter and limits);
  - ADR-019 §2.2 (more `unknown` reasons, §3.3 and §3a; the binding and precedence, §3a.4 and
    §3a.5), §2.3 (binding on Base, §3a.4), §2.6 (what two sources agree on, §3a.6), §2.7 (the
    method lists, §2, §4 and §3a.8) and §2.8 (the evidence gains a chain-specific part and source
    digests, §2 and §3a);
  - ADR-009 §2.3 and §2.4 for mainnet: the switch and the per-network ceiling (§3a.7).
- Owner of the code that follows: as ADR-019 §6. The shared part and each chain's part are separate
  files, so Base and Solana can be written in parallel without touching the same file (§2).

## 1. Context

The coordinator moved Solana from "after Base" to "in parallel with Base" (7659876630), asked for
real test vectors on both chains, and added Base Builder Codes, a condition of the Base Builder
Grants (7662879375). ADR-019 left three things for this ADR: how Solana reads a transfer and binds
it to an action, how the code is split, and the vectors.

## 2. The split: shared part and per-chain part

In `packages/connectors-verified/src/chain/`:

| File          | Holds                                                                                                                                                                                                                                                                                                     | Written              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `shared.ts`   | the outcome type (`pass` / `fail` / `unknown` and every reason code), the two-source rule, the 60-second time rule, the comparison with the snapshot, the nonce and its two encodings (§3.4), the per-network transaction-id form check, the evidence object with a typed `chain_specific` part per chain | first, by C3, alone  |
| `port.ts`     | the `chain_read` port (ADR-019 §2.7) with **both** method lists (§3.2, §4) fixed in its first PR                                                                                                                                                                                                          | the next PR, alone   |
| `evm-base.ts` | Base: logs, pairing, finality, canonical hash (ADR-019 §2.3–2.4), Builder Code read (§4)                                                                                                                                                                                                                  | after port, parallel |
| `solana.ts`   | Solana: §3                                                                                                                                                                                                                                                                                                | after port, parallel |

The per-chain interface: `readPayment(port, network, txRef, nonce) → ChainReading`, where
`ChainReading` is the chain-neutral record `shared.ts` judges: found, succeeded, final, block id and
time, the bound transfers (payer, payee, amount), the other transfers of the asset that matter
(refunds, other legs), and the source's chain identity. A chain file never decides `pass`;
`shared.ts` does, once, for both. The two sources must agree on the **whole** normalised
`ChainReading`, not only on the matched transfer, so one lying source cannot hide a refund or a
second leg. The re-check job and the database changes of ADR-019 §2.5 are chain-neutral and
unchanged. Solana's end-to-end tests need C1's networks list (§3.1) first.

## 3. Solana

### 3.1 Networks, assets and addresses (amends ADR-009)

- Mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` and devnet
  `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (CAIP-2: the first 32 characters of the genesis hash),
  each with its USDC mint only, CAIP-19 namespace `token` (`…/token:<mint>`). The mint addresses come
  from Circle's published list and are checked against it in the PR that adds them. Devnet is
  `testnet` (ADR-019 §2.9: not signed, not publishable, "test network").
- **Address form per network** (ADR-009 §2.3 and §2.6 today accept only `0x` and 40 hex and
  lower-case them, which would refuse or corrupt a Solana address):
  - EVM: `0x` and 40 hex, lower-cased, as now;
  - Solana: base58 decoding to exactly 32 bytes, **case kept**, compared exactly.

  The same rule applies to `wallet`, `pay_to`, the wallet key of the limits and `allowed_recipients`
  (ADR-009 §2.4). C1 changes the closed list, the adapter of `packages/x402-payment` and the limit
  functions; C3 changes the contract.

- **Transaction id per network:** EVM `0x` and 64 hex; Solana a base58 signature decoding to exactly
  64 bytes. Anything else ends as `not_found` at once, without a read.

### 3.2 Reading the transaction

One method for the payment, `getTransaction(signature, { commitment: "finalized", encoding:
"jsonParsed", maxSupportedTransactionVersion: 0 })`, and `getGenesisHash` for the network check.
Nothing else: `sendTransaction`, `requestAirdrop`, `simulateTransaction` and every other method are
refused by the port.

- **Final:** an answer at commitment `finalized` exists. A `null` answer is `not_found` (re-checked in
  the first hour, terminal after it). `pending_finality` does not occur on Solana.
- **Succeeded:** `meta.err` is `null`.
- **Accounts** are compared on the resolved public keys of jsonParsed `accountKeys`, which include
  addresses loaded from lookup tables.
- **An RPC error for a newer transaction version** (the scheme allows v1 transactions; version 0 is
  the most this read accepts) is `unknown` `unsupported_transaction_version`, terminal, never
  `not_found`, when both sources answer it (§3a.6).
- **A Token-program instruction returned unparsed** (`programId` and `data`, no `parsed`) is
  `unknown` `source_unusable` (re-checked): it could hide a transfer or a refund.
- Token-2022 and every other program are ignored for transfers. That is safe here: the USDC mints are
  owned by the classic SPL Token program, so no other program can move them. The x402 scheme accepts
  Token-2022 for other mints; Levyrail's closed list has none.

### 3.3 Transfers, binding and the result

The associated token account (ATA) is derived by the adapter from (owner, classic Token program,
mint), off-curve owners allowed. Write ATA(w) for the wallet's and ATA(p) for the payee's.

- **Binding:** the transaction is bound to this action when it carries **exactly one** Memo
  instruction of the SPL Memo program v2 (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) among the
  **outer** instructions, placed after the transfer (when the transaction has one), whose UTF-8
  data is the action's nonce as 64 lower-case hex (§3.4), and whose only account is the approved
  wallet as a signer (§3a.4). Memo v1 and memos inside inner instructions do not count. Any other
  memo data or accounts, no memo, or two or more: not bound.
- **Transfers considered:** every `transferChecked` and `transfer` of the SPL Token program, outer
  and inner, whose source is ATA(w) (for `transfer`, which carries no mint, the derived ATA(w) of the
  USDC mint already fixes the mint; the owners are then cross-checked, §3a.3).
- **Payer** is the owner of the source, i.e. the source must be ATA(w). The signer must be the wallet
  itself: if the instruction's `authority` is not the wallet (a delegate) or a `multisigAuthority` is
  present, the result is `unknown` `unsupported_signer` (terminal), never `fail`.
- **With a bound transaction:**
  - exactly one transfer from ATA(w) to ATA(p) with the approved amount → candidate for `pass`
    (time, sources, finality, refunds as below);
  - one transfer from ATA(w) to ATA(p) with another amount → `fail`;
  - one transfer from ATA(w) and none to ATA(p) (another destination) → `fail` (payee);
  - two or more transfers from ATA(w) to ATA(p) → `multiple_matches`;
  - transfers from ATA(w) to other destinations next to the one to ATA(p) (an x402 split payment) →
    `unknown` `split_payment` (terminal), never `fail`;
  - no transfer from ATA(w) at all, in a succeeded transaction → `unbound_transfer`;
  - a failed transaction (`meta.err` not null) → `fail`, judged on its binding only (§3a.5).
  - While the fallback of §3a.4 holds, every result above except `unbound_transfer` rests on the
    binding and is `binding_unconfirmed` instead (§3a.5).
- **Not bound:** `unknown` `unbound_transfer`, as a foreign nonce on Base.
- **Refund:** any transfer of the mint whose source is ATA(p), to whatever account, →
  `refund_in_transaction` (it fails safe).
- **Overpayment:** the x402 scheme lets a payment be "at least" the amount; Levyrail compares with
  the approved amount exactly, so one unit more is `fail`. The receipt text says the amount differs
  from the approval, not that the payment was invalid for the seller.

### 3.4 The memo and the client

- The x402 SVM `exact` scheme requires the client to include one Memo: the seller's `extra.memo` if
  it set one, otherwise a random value of at least 16 bytes in hex. **Levyrail's memo is that memo:**
  `@levyrail/sdk`, `@levyrail/mcp-server` and `@levyrail/agentkit` (ADR-024, which supersedes the
  "after the debut" of ADR-019 §2.6) put the 64-hex nonce where the stock client would put
  its random value, after the transfer, so there is still exactly one memo. They list the wallet as
  the memo's one signer account (§3a.4), which the stock client never does.
- **When the seller sets its own `extra.memo`**, the memo must be the seller's: the payment is not
  bound and ends `unbound_transfer`, never `VERIFIED` and never `FAILED`. The integration guide says
  so.
- **One nonce, two encodings, fixed in `shared.ts`:** `x402.nonce` on the token response is `0x` and
  64 lower-case hex (ADR-019 §2.3); the EIP-3009 `nonce` is the same 32 bytes; the Solana memo is
  the same 64 hex **without** `0x`.

### 3.5 Time, sources, evidence

- Time: `blockTime` (seconds) against `payment_nonce_at` with ADR-019's 60-second rule. A `null`
  `blockTime` is `source_unusable`, re-checked.
- Two independent sources (ADR-019 §2.6), each checked with `getGenesisHash` against the network,
  agreeing on the whole `ChainReading` (§2). Variables `LEVYRAIL_CHAIN_RPC_SOLANA_1`, `_2`,
  `_SOLANA_DEVNET_1`, `_2`; the public `api.mainnet-beta.solana.com` endpoint is for staging only.
- Evidence: as ADR-019 §2.8, with the signature for the tx hash, the slot for the block, and in
  `chain_specific` the instruction's position (outer index, inner index). The per-org evidence key
  uses `provider` `solana` and `object_id` = network + signature + position.

## 3a. Rules for both chains (C4 7737709509, before acceptance)

This section amends ADR-019 and §2–§5 of this ADR. **Where any earlier sentence of either ADR
differs from it, this section wins.**

### 3a.1 Amounts (F2, rule 1)

- **EVM:** the `Transfer` log's `value` (a 32-byte word) and every JSON-RPC quantity (hex) are
  parsed to `bigint` only (ADR-019 §2.7).
- **Solana:** `transferChecked` uses `tokenAmount.amount`, and `transfer` uses `amount`. Both are
  the raw integer **string**, parsed to `bigint`. `uiAmount` and `uiAmountString` are never read.
  A `transferChecked` must also name the approved mint, with the decimals of the closed list (6 for
  USDC). A new Solana asset brings its decimals with its closed-list entry; they are never assumed
  to be 6. Until such an entry exists, a Solana approval for any asset other than the listed USDC
  ends `unsupported_transaction` (C4 7753774526).
- In a succeeded transaction, an amount that does not parse as an unsigned integer, or a
  `transferChecked` from ATA(w) with another mint or other decimals, is `unknown`
  `unsupported_transaction` (terminal). It is a fact of the transaction, not a fault of a source,
  so it holds no re-check slot.

### 3a.2 What a reading holds (F5, F7)

`ChainReading` (§2) lists **every transfer of the approved asset in the transaction whose source or
destination is the payer's account or the payee's account**, outer and inner:

- on EVM: the `Transfer` logs of the approved asset address with `from` or `to` equal to the wallet
  or `pay_to`;
- on Solana: the SPL Token transfers with source or destination equal to ATA(w) or ATA(p).

It also holds:

- found, succeeded and final;
- the block (its hash on Base; slot and blockhash on Solana) and its time;
- the chain identity;
- the binding facts of §3a.4.

Its parts:

- **Bound transfers:**
  - Base: each `Transfer` paired with an `AuthorizationUsed` that binds (§3a.4).
  - Solana: in a bound transaction, **each transfer from ATA(w), whatever its destination**. The
    binding belongs to the transaction, not to one instruction.
- **`shared.ts` judges the bound transfers the same way on both chains** ("the payee's account" is
  `pay_to` on Base and ATA(p) on Solana):
  - none: `unbound_transfer`;
  - exactly one, to the payee's account: a candidate for `pass` (amount, time, refunds);
  - exactly one, to another destination: `fail` (payee), after the `unsupported_destination` check
    of §3a.3. A bound Solana transaction whose one transfer from ATA(w) goes elsewhere therefore
    reaches `fail` exactly as a bound Base transfer to another address does;
  - two or more, all to the payee's account: `multiple_matches`;
  - two or more, some to the payee's account and some elsewhere: `split_payment` (terminal);
  - two or more, none to the payee's account: `fail` (payee).
- **Other legs:** on Base, a transfer from the wallet that is not bound, next to a bound one, is
  `split_payment` (terminal). On Solana a bound transaction has no unbound transfer from ATA(w).
- **Refund:** any listed transfer whose **source is the payee's account** is
  `refund_in_transaction`.
- **Paid from elsewhere:** a listed transfer into the payee's account whose source is not the
  payer's account, when no bound transfer goes to the payee's account, is `unknown`
  `unsupported_transaction` (terminal), never `fail`: the payee may have been paid by another
  route (for example ATA(w) → an intermediate account → ATA(p)).

### 3a.3 Solana: the reads, accounts and owners (F1, F6)

- **Two reads per source, the same method** (amends §3.2):
  - `getTransaction` with `encoding: "jsonParsed"`, for transfers, balances and owners;
  - `getTransaction` with `encoding: "json"`, for the binding. `jsonParsed` returns a memo as its
    text only, without its accounts.

  Both use `commitment: "finalized"` and `maxSupportedTransactionVersion: 0`. Both answers of one
  source must describe the same transaction, or that source is `source_unusable`. "The same"
  means, on what both encodings show: the same signatures and slot; the same recent blockhash;
  the same ordered account-key list (static keys, then loaded writable, then loaded read-only);
  the same number of outer instructions and the same program id at each outer index; and, where
  `jsonParsed` leaves an instruction unparsed, the same accounts and data. The memo is matched by
  its position: the parsed text at that outer index must equal the UTF-8 of the raw data at the
  same index in the `json` read. The two-source rule of §3a.6 covers both.

  Tightening (review of the reader): the inner instructions are matched the same way, group by
  group at each outer index; a parsed Token `transfer` or `transferChecked` must match its raw
  instruction (tag 3 or 12, the u64 amount, the decimals byte, and the source, mint, destination
  and authority at their account positions); and a classic Token instruction that `jsonParsed`
  parses as any other type counts as unparsed (§3.2 and the failed-transaction rule below) unless
  its type moves no tokens (account, mint and multisig set-up, revoke, freeze and thaw, the
  read-only queries; the reader names the list) and its raw data carries that type's tag.
  `approve` and `approveChecked` count as unparsed: they leave a standing delegate on the token
  account, which a reading cannot show (fail closed).

- In the raw answer:
  - an instruction's program is `accountKeys[programIdIndex]`, with the loaded addresses appended
    in order: writable ones first, then read-only ones;
  - the memo program and the wallet must be **static keys** of the message (an index into
    `accountKeys` itself, never a loaded address), or the memo does not bind;
  - its accounts are indices into the same list;
  - a key is a signer when its index is below `header.numRequiredSignatures`;
  - memo data is base58-decoded, then read as UTF-8.
- **Owner cross-check** in a succeeded transaction, for every account a listed transfer uses. An
  account created or closed in the transaction appears in only one of `preTokenBalances` and
  `postTokenBalances`; **one side present suffices**.
  - For ATA(w) and ATA(p): each side that is present gives the derived owner and the approved
    mint.
  - For any other listed account: each side that is present gives the approved mint, and both
    sides, when present, give the same owner. That owner feeds the Destinations rule below.
  - Otherwise the result is `unknown` `unsupported_transaction` (terminal): an owner changed
    inside the transaction is a fact of it.
  - Neither side present is `source_unusable` (re-checked): a source that leaves out a balance it
    must hold. An account created and closed in the same transaction is also in neither list; it
    is accepted as `source_unusable` too, since a reading cannot tell it from a faulty source.
- **Destinations:**
  - a destination that is not ATA(p) but whose owner is `pay_to` is `unsupported_destination`
    (terminal);
  - a destination owned by anyone else is `fail` (payee).
- **A failed transaction** (`meta.err` not null) is judged on its binding only (§3a.5). It skips
  the owner cross-check, the amount, mint and decimals checks of §3a.1 and the unparsed-Token rule
  of §3.2, since it may hold exactly the inconsistency that made it fail. The two-reads match
  above, the two-source rule (§3a.6), `blockTime` and the genesis check still apply: its binding
  rests on the `json` read. An unparsed Token instruction could be a transfer from ATA(w), so the
  binding memo must also come after every one of them, outer or inside an outer instruction
  (counted at that outer index); otherwise the transaction is `unbound_transfer`, never `fail`.

### 3a.4 Binding (F1 and the Base nit)

- **Base:** a transfer is bound when its `AuthorizationUsed` has **both** the approved wallet as
  `authorizer` **and** this action's nonce.
  - This action's nonce used by another authorizer is `unbound_transfer`, never `fail`. When that
    transfer pays `pay_to`, the payee is paid from elsewhere with no bound transfer (§3a.2), which
    comes first in the precedence (§3a.5, step 8): `unsupported_transaction`, terminal, never
    `pass` (C4 7752421948).
  - So "payer differs → `fail`" (ADR-019 §2.2) no longer occurs.
- **Solana (F1):** the binding memo of §3.3 must also have **exactly one account, the approved
  wallet, and that account must be a signer** (read as in §3a.3). The Memo v2 program requires
  every listed account to have signed.
  - The memo is matched by **program id** (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`), never by
    a parsed name.
  - A memo equal to the nonce with no account, another account, or more than one account is not
    bound: `unbound_transfer`.
  - An off-curve wallet (a smart wallet, a program-derived address) cannot sign a transaction, so
    it can never carry this memo: its payment ends `unbound_transfer`.
- **What the Solana binding proves, and what it does not:** the wallet's own client signed a memo
  that names the wallet and this action's nonce. Only Levyrail's own clients (`@levyrail/sdk`,
  `@levyrail/mcp-server`, `@levyrail/agentkit`) add such a memo. It cannot stop a client that a
  seller hands to a buyer from adding one, so the integration guide tells users to sign only with
  their own client. This is a stated residual risk for the audit of 23/12.
- **A second residual risk:** on Solana the nonce is not single-use on chain (unlike EIP-3009 on
  Base). A client that retried could pay twice, and one transaction would still pass. Levyrail's
  client libraries never retry the paid request (ADR-024 §2.3). For the same reason, a reported
  failed transaction ends `fail` even if a later manual payment with the same memo succeeded.
- **The client version pin:** the rule depends on how x402 clients build their memo. It was checked
  against the stock SVM client `@x402/svm` 2.34.0, by reading its published source; the repository
  does not depend on it today. Its own PR before `solana.ts` (§7 step 1) adds
  it as a dev dependency of `packages/connectors-verified`, pinned exactly. A test builds a stock-client Solana payment in
  memory (no network) and asserts that its memo lists no account. It also asserts the installed
  version, so a version change **fails loudly**, and the rule is re-checked before the pin moves.
- **Fallback until it is proven on a real network:** a bound Solana reading that would
  otherwise end at 15–19 of §3a.5 (`refund_in_transaction`, `split_payment`, `multiple_matches`,
  `fail`, `pass`) is `unknown` `binding_unconfirmed`. The reason is **terminal**: no re-check
  slot is held and nothing is read again, since only a code change can alter it. The evidence
  keeps each source's full normalised reading (§3a.6), so the lift can re-judge stored results
  without a chain read.
  - The fallback is lifted only by the PR that adds the recorded vector
    `fixtures/chain/solana-devnet/pass-signer-memo.json` (§5): a signer-listed memo accepted by a
    real facilitator and settled on devnet.
  - That PR also re-judges each stored `binding_unconfirmed` result once, from its evidence, never
    by a data update; an action a person has already resolved in manual review keeps that
    resolution.
  - The mechanics are defined in that PR's ADR note, with C4 as the gate, before any code: how the
    job claims each action; which evidence key it uses (ADR-019 §2.5 applies the key on `pass`
    only); how a result is recorded beside a manual resolution (ADR-015 has no such mode yet); and
    a check of the stored reading's schema version and digest (§3a.6) before it is re-judged, the
    result being `unknown` when the check fails.

### 3a.5 Failed transactions and precedence (F4)

- **A failed transaction** is judged on its binding only, never on its transfers, since it moved
  nothing:
  - when its binding is visible and binds, it is `fail`, whether or not it holds a transfer from
    ATA(w) (on Solana, `binding_unconfirmed` while the fallback holds);
  - otherwise it is `unbound_transfer`.
  - Of reasons 10–18 below, only `clock_anomaly`, `unbound_transfer`, `binding_unconfirmed` and
    `fail` apply to it; the transfer reasons (`unsupported_signer`, `unsupported_destination`,
    `refund_in_transaction`, `split_payment`, `multiple_matches`) do not. Reasons 1–9 apply as to
    any reading, except the checks of §3a.3 that a failed transaction skips.
  - Why the chains differ: a failed Solana transaction keeps its message, so its memo is visible;
    a reverted Base transaction has no logs, so no `AuthorizationUsed` binds it and it is always
    `unbound_transfer`.
- **Precedence.** One reading can meet several outcomes; its result is the first that applies, in
  this order:
  1. `network_disabled`
  2. `no_sources`
  3. `source_unreachable`
  4. `source_unusable`
  5. `sources_disagree`
  6. `not_found`
  7. `unsupported_transaction_version`
  8. `unsupported_transaction`
  9. `pending_finality`
  10. `clock_anomaly`
  11. `unbound_transfer`
  12. `unsupported_signer`
  13. `unsupported_destination`
  14. `binding_unconfirmed`
  15. `refund_in_transaction`
  16. `split_payment`
  17. `multiple_matches`
  18. `fail`
  19. `pass`

  `binding_unconfirmed` (14) applies on Solana only, while the fallback of §3a.4 holds, to a bound
  reading that would otherwise end at 15–19: every result that rests on the binding. The lift
  re-judges them all. Base is unaffected. Any doubt about the reading or the binding therefore
  ends before `fail`.

- **Endings over time** (ADR-019 §2.5) sit outside the list. They replace a re-checked reason
  (3, 4, 5, 6 within the first hour, and 9) when its limit is reached: `not_found` after one hour,
  `finality_timeout` after 24 hours, `recheck_limit` when the org's re-check slots are full.

### 3a.6 Two sources (F7; amends ADR-019 §2.6)

- The two sources must agree on the **whole normalised `ChainReading`** (§3a.2), both Solana reads
  included. Any difference is `sources_disagree` (re-checked).
- One source finds the transaction and the other does not: `sources_disagree` (re-checked). It is
  never `not_found`, and never `pass` on one source.
- The evidence stores, for each source, its label, its **full normalised reading**, the schema
  version of that reading and the reading's SHA-256. It is private evidence: no URL, no key
  (ADR-019 §2.8).
- **The Solana block is its slot** (C4 7753774526). `getTransaction` names no block hash, and a
  transaction's `recentBlockhash` is not the block it landed in, so the evidence's `block.hash` is
  `null` on Solana and `chain_specific` carries `recent_blockhash`. Within a reading, the
  `recentBlockhash` stands in the block's `hash`, so the two sources still compare it. There is no
  `getBlock`.
- **A Solana answer of JSON-RPC error -32015** (a transaction version above
  `maxSupportedTransactionVersion`) is `unsupported_transaction_version` only when **both** sources
  answer -32015. One -32015 beside a reading or a `not_found` is `sources_disagree` (one source
  finds the transaction, the other does not). Beside another error the
  precedence of §3a.5 holds: beside an unreachable source it is `source_unreachable`, beside any
  other `source_unusable`. The port carries the error's `code` only, a number (`rpc_code`), never
  its message or data (C4 7753774526).
- **A body of a newer version** (a source that returns a version above 0 although the call asked
  for at most 0) is the same answer as -32015 once both of that source's reads agree on its whole
  envelope (§3a.3): a source that sends the body and one that sends the error agree. A body out of
  form is `source_unusable`, as any other.

### 3a.7 The mainnet switch and low limits (F3)

- **`LEVYRAIL_X402_MAINNET`**, `off` (default) or `on`, read by the API and the worker. It governs
  the **on-chain check** on mainnet networks: `eip155:8453`, and Solana mainnet once C1 adds it to
  the closed list. Test networks are not affected.
  - **While `off`:**
    - A Base mainnet `x402.payment` works as today (ADR-009: proposal, approval, token, report,
      `self_reported`), with no `chain_payment` planned. The one difference is the ceiling below,
      which applies whatever the switch.
    - A Solana mainnet proposal is refused by the API's adapter before the database, as for a
      network outside the closed list (`422 invalid_payload`, spec `x402.payment` payload). Solana
      has no self-reported path.
    - A `chain_payment` queued before the switch went off ends `network_disabled` (terminal): "Not
      checked on chain: checks for this network are switched off".
  - **While `on`:** mainnet proposals plan `chain_payment`, and Solana mainnet proposals are
    accepted.
  - **Where the list is decided:** the closed list, including Solana mainnet and its ceiling, is in
    C1's migration and is the same for both switch positions. Only the API's adapter and the worker
    read the switch; nothing in SQL does.
  - The presence of RPC variables alone decides nothing.
- **Low limits while mainnet is new:**
  - a **ceiling per network** in the closed list (C1's migration), applied inside the same SQL
    limit check as the org's own limits (ADR-009 §2.4), so no environment value reaches SQL;
  - initial values, in atomic units of USDC: `1000000` per payment (1 USDC) and `5000000` per wallet
    key per day (5 USDC);
  - the wallet key is the per-org key of ADR-009 §2.4 (rule 2);
  - an org's own limit can be lower, never higher;
  - the limit that applies is the lower of the org's own limit and the ceiling;
  - it is checked at proposal, at approval and at token issue, exactly where ADR-009 §2.4a checks
    the org's limits;
  - `set_wallet_limit` still accepts a higher value, but that value cannot raise the limit that
    applies;
  - a proposal over the ceiling gets ADR-009's existing wallet-limit refusal;
  - `limit_snapshot` records the ceiling when it is the limit that applied;
  - raising the ceiling is a migration (C1) with C4 as the gate.

  ADR-019 §2.5's read limits apply unchanged.

- Owners:
  - C1: the closed list, the ceiling and the limit check;
  - C2: the variable, `render.yaml` and the runbook;
  - C3: the spec text, including the `network_disabled` text and the new reason
    `unsupported_transaction` (terminal, with its receipt text), which `shared.ts` adds to its
    reason list in its first PR.

### 3a.8 Evidence and the port (nits)

- **Evidence:**
  - the Base transaction hash is lower-cased before it is stored or used in the evidence key;
  - Builder Code data records the one source it came from (§4(c));
  - each source's reading digest (§3a.6).
- **Port:** the port keeps one method list per network family. An EVM origin is sent only the EVM
  methods; a Solana origin only `getTransaction`, in the two encodings of §3a.3, and
  `getGenesisHash`. Anything else is refused. ADR-023 §5.3 adds three Solana reads for the anchor
  check, each with exactly one parameter shape: `getSignatureStatuses`, `getBlockHeight` and
  `getEpochInfo`.
- **A source refused at load** (C4 on #1437, S2): "the second is `source_unusable`" in ADR-019
  §2.6 describes the source, not the result.
  - The loader drops a source that is malformed, not `https`, or a second one with the same label
    or host. It leaves a note naming the variable, the label and the problem, never the URL.
  - A network left with fewer than two sources ends `unknown` `no_sources` at once. That is
    terminal: a configuration problem that no re-check can fix.
  - The judge's own rule, that two answers sharing a label are `source_unusable` (re-checked), is
    a second guard for answers that reach it. It is not the path of a refused configuration.
  - Tests: the loader drops and notes the second source (`chain-port.test.ts`); one answer ends
    `no_sources`, terminal (`chain-shared.test.ts`).
- **The transport** (C4 on #1437, S1): `port.ts` states the rules, and the worker implements
  `ChainReadPort` in its own PR (§7 step 1).

### 3a.9 A succeeded report that names no transaction (note to the spec PR)

When `chain_payment` is planned and the `succeeded` report has no `x402` block, there is nothing to
read. The check ends at once as `unknown` `not_found` (terminal, listed for manual review like every
terminal `unknown`), with nothing read: the evidence's `transaction`, block, transfer fields,
`final` and `nonce_matched` are `null` and `sources` is empty. The report route is unchanged
(refusing such a report would change the API); the receipt reads "Could not confirm on chain: held
for review". A `fail` resting on two or more bound transfers none to the payee shows the first by
position (§3a.2), so its evidence names one transfer.

### 3a.10 A receipt from a block that is not canonical (amends ADR-019 §2.4 and §5 item 1)

ADR-019 §2.4 calls this `sources_disagree`, but one source alone cannot produce that result.

- A source whose `eth_getBlockByNumber(receipt.blockNumber, false).hash` is not the receipt's
  `blockHash` gives an `unusable` answer. The result is `source_unusable`, re-checked for up to the
  24 h of ADR-019 §2.5, since a reorg settles well within that window.
- Reading it as `not_found` was rejected: on both sources that would end terminal after 1 h.
- Vectors: one canonical source and one not → `source_unusable`; both not → `source_unusable`;
  never `pass` (C4 7752421948).

## 4. Base Builder Codes (coordinator 7662879375)

Builder Codes (ERC-8021, Schema 2) are codes registered on base.dev that a facilitator appends as a
suffix to the calldata of the settlement transaction, through the x402 `builder-code` extension. Per
the extension: the **server** (seller) declares its app code `a`; the **client** attaches up to five
service codes `s` and echoes `a`; the **facilitator** adds its wallet code `w`, builds the Schema 2
suffix and appends it. A service code is self-reported by the client; nobody verifies it.

Answers to the coordinator's questions:

- **(a) Levyrail's role:** Levyrail does not pay, settle or sell. When the agent pays through
  `@levyrail/sdk` or `@levyrail/mcp-server` (the client side that also sets the nonce), that library
  registers the client extension and adds **Levyrail's code as one service code `s`**. Attribution
  then needs both that client extension and a facilitator that processes the extension (CDP's
  facilitator does, on EVM). With another client or facilitator nothing is attributed, and no text
  claims otherwise. Since `s` is self-reported, public text says "Levyrail's code is attached when
  you pay through the Levyrail SDK", never that Base or anyone verified it.
- **(b) Effect on verification: none.** The suffix is in the calldata; USDC ignores trailing
  calldata, and ADR-019 reads only the `AuthorizationUsed` and `Transfer` logs. A vector with and
  without a suffix gives the same result.
- **(c) Evidence, for information only.** `evm-base.ts` adds `eth_getTransactionByHash` (amends
  ADR-019 §2.7's list) in a **separate** call on one source, after the payment check. It parses an
  ERC-8021 suffix at the end of the outer transaction's input, if any, and records in
  `chain_specific` (amends ADR-019 §2.8) `builder_codes: { source, read, present, levyrail_in_s }`,
  `source` being the label of the one source read. Its failure (timeout, an `input` over the
  bounded-http limit, a malformed suffix, a tagged or byte-order-marked text) records
  `read: "unavailable"` and never touches the payment result or makes a source unusable. A read
  whose `source` is not one of `evidence.sources[].label` is held as `builder_codes: null`, so it
  can never make the evidence fail the contract (C4 on #1449). For an
  ERC-4337 or ERC-6492 payment the suffix may not be at the end of the outer input; that reads as
  `present: false`. Never on the public receipt or in the signed payload.
- **(d) Solana:** no Builder Codes; Base only.
- **The code itself** is public. The founder registers it on base.dev; the SDK reads it from a
  constant in the package, never from the agent or the tenant. C3 writes the click steps in the x402
  runbook once this ADR merges. The worker's read takes `levyrailCode` the same way: from a package
  constant or the server's configuration, never from a request or a tenant. The wiring PR tests
  this (C4 on #1449).
- **Founders Fuel (7662949635) items 1–3** are confirmed on #278 only when each runs on staging, with
  the SHA.

## 5. Test vectors (both chains)

- **Files** in `packages/connectors-verified/test/fixtures/chain/<network>/<case>.json`: the exact
  JSON-RPC answers of each source, recorded once, with the request (method and parameters, the
  source **label** only: never a URL or a header) and the date. The recording fake that replays them
  lives in `test/support/` (ADR-019 §5) and refuses any request not in the file. A test fails if a
  fixture contains `http` or a key-shaped string.
- **Recorded from real test-network transactions** (Base Sepolia, Solana devnet), made with the
  staging wallet (C2's runbook; addresses only in Levyrail, keys with the founder):
  - `pass`: a payment with a Levyrail nonce (Base) or memo (Solana), final;
  - `fail`: a bound payment to another payee, and one of one unit more;
    a failed Solana transaction (sent with `skipPreflight`);
  - `unknown`: a Base payment read before finality; an unbound payment (no nonce, a client's own
    nonce, a seller memo).
- **Derived from recorded answers** (edited copies, marked so in the file), for what cannot be made
  on chain without deploying a contract or is a fault: two payments or a refund in one transaction
  (Base), a source that disagrees (block hash, slot, or a hidden refund), a wrong chain id or genesis
  hash, a forged `AuthorizationUsed` from another contract, a non-canonical block, a 120-second
  earlier block time, a calldata suffix with and without Levyrail's code, a Solana `null` answer
  (`not_found`), and the Solana cases of §3: a delegate signer, a multisig, a transfer to a non-ATA
  destination, a split payment, a "transfer" of another program or of Token-2022, a memo before the
  transfer, two memos, a memo only in an inner instruction, a v0 transaction with a lookup table, an
  unparsed Token instruction, a newer transaction version, and a smart-wallet payment (off-curve
  owner, its ATA derived: `unbound_transfer`, §3a.4).
- **Added by §3a:**
  - a memo equal to the nonce with no account, and one with another account (`unbound_transfer`);
  - a signer-listed memo (`binding_unconfirmed` until the recorded vector
    `solana-devnet/pass-signer-memo.json`, then `pass`);
  - a changed `@x402/svm` version (the pin test fails);
  - this nonce used by another authorizer on Base (`unbound_transfer`; when it pays `pay_to`,
    `unsupported_transaction`, §3a.4);
  - a reverted Base transaction (`unbound_transfer`);
  - a `transferChecked` with another mint or other decimals (`unsupported_transaction`);
  - an owner that disagrees in the token balances, and pre and post balances that disagree
    (`unsupported_transaction`);
  - a payment to an ATA(p) created in the transaction, present in the post balances only (a
    candidate for `pass`);
  - a token balance missing on both sides for a listed account (`source_unusable`);
  - a bound Solana transaction whose one transfer from ATA(w) goes elsewhere (`fail`, payee);
  - a bound transaction in which the payee's account is paid from another source and no bound
    transfer reaches it (`unsupported_transaction`);
  - a memo whose wallet or program is a loaded address (`unbound_transfer`);
  - a non-ATA destination owned by the payee (`unsupported_destination`);
  - a second leg from the payer on Base (`split_payment`);
  - one source that finds the transaction while the other does not (`sources_disagree`);
  - a mainnet check while the switch is off (`network_disabled`);
  - the two Solana reads of one source describing different transactions (`source_unusable`);
  - a failed Solana transaction with a bound memo whose balances are inconsistent (`fail`);
  - while the fallback holds, each Solana vector above expected as `pass` (or a candidate for it),
    `fail`, `refund_in_transaction`, `split_payment` or `multiple_matches` names
    `binding_unconfirmed` as its current result and the other as its result after the lift;
  - for each adjacent pair in the precedence list that can occur together, one reading that meets
    both (the higher wins).
- Recording is a manual script, never run in CI; CI only replays. Until the staging wallet exists the
  code is written against derived vectors; the PR with the recorded ones lands before the debut.

## 6. Rejected

- **Balance deltas on Solana** (ADR-019 §3).
- **Payer = the instruction's `authority`:** a delegate or multisig signer would turn an honest
  payment into a false `FAILED`.
- **`fail` for the legs of a split payment:** they are not a wrong payee of this action's payment.
- **Builder Codes in the signed or public receipt:** attribution is not a fact about the payment's
  outcome.
- **Calling Levyrail's service code "verified" or attributing Levyrail when the agent used another
  client:** a claim Levyrail did not earn (public text says only what is true).

## 7. Plan

1. `shared.ts` with the evidence type and derived vectors (C3), right after ADR-019's spec PR;
   then `port.ts` with both method lists in the next PR, before any chain file; then the exact
   `@x402/svm` pin with its stock-memo test in its own PR, before `solana.ts` (split at the gate
   reviews, to keep each PR reviewable); C1's networks list, address forms and limits in parallel.
   The worker's HTTP transport of `chain_read`, the implementation of `ChainReadPort`, comes in
   its own PR with the worker registry (ADR-019 §6 step 3), before any job reads a chain. It sits
   in `apps/worker` (C1's area: C1 writes it, or OKs C3's PR). It has one test per rule:
   - POST only, to a source for which `isConfiguredSource` holds (any other is `refused`);
   - only the call that `checkedCall` returns is sent;
   - a redirect is never followed (`unreachable`);
   - the `bounded-http` time and size limits apply (`unreachable`, or `unusable` when oversize);
   - one JSON-RPC body per request, and the answer's `id` must match;
   - an error object, a non-JSON answer or no `result` is `unusable`;
   - quantities are parsed only as `bigint` from hex;
   - the URL is never in a log, error, `/ready`, job payload or evidence.
2. In parallel: `evm-base.ts` (with the Builder Code read) and `solana.ts`, each with its own
   vectors, by two subagents on separate files (C3). `evm-base.ts` comes in two PRs (C4
   7752421948): the payment reader first, then the Builder Code read. Its interface is
   `readBase(port, sources, approved, transaction) → SourceAnswer[]`, one answer per source for
   `judge`, in place of the `readPayment(port, network, txRef, nonce)` of §2: binding needs the
   wallet and `pay_to` as well as the nonce.
   The reader trusts `approved.asset`: only logs it emitted bind. The wiring PR therefore takes the
   snapshot's asset only from the closed list (the network's USDC), never from a request, and tests
   it (C4 on #1445, S2).
3. SDK and MCP server: nonce (Base), memo (Solana), Levyrail's service code (Base) (C3).
4. Recorded vectors from the staging wallet (C3 with C2), before the debut.

Code starts after the reset of 16/12 14:00.
