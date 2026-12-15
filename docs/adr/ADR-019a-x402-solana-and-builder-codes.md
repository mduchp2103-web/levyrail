# ADR-019a — x402 on chain: the shared part, Solana, test vectors and Base Builder Codes

- Status: **Accepted** with §3.6 (C4 7737709509: F1 blocking, F2–F7 and nits; coordinator
  7659876630 point 3 and 7662879375)
- Date: 2026-12-13
- Ticket: x402 on-chain verification · hard rules 1, 2, 6, 10 and 16
- Follows: **ADR-019** (#1321, the Base decision). Everything in ADR-019 holds for Solana unless
  this ADR says otherwise; "ADR-019 §n" refers to it.
- Amends:
  - ADR-009 §2.3 and §2.6, and the wallet-limit rules of ADR-009 §2.4: addresses, assets and the
    closed list per network (§3.1; C1's list, adapter and limits);
  - ADR-019 §2.2 (more `unknown` reasons, §3.3 and §3.6; the binding and precedence, §3.6.4 and
    §3.6.5), §2.3 (binding on Base, §3.6.4), §2.6 (what two sources agree on, §3.6.6), §2.7 (the
    method lists, §2, §4 and §3.6.8) and §2.8 (the evidence gains a chain-specific part and source
    digests, §2 and §3.6);
  - ADR-009 §2.3 and §2.4 for mainnet: the switch and the low limits (§3.6.7).
- Owner of the code that follows: as ADR-019 §6. The shared part and each chain's part are separate
  files, so Base and Solana can be written in parallel without touching the same file (§2).

## 1. Context

The coordinator moved Solana from "after Base" to "in parallel with Base" (7659876630), asked for
real test vectors on both chains, and added Base Builder Codes, a condition of the Base Builder
Grants (7662879375). ADR-019 left three things for this ADR: how Solana reads a transfer and binds
it to an action, how the code is split, and the vectors.

## 2. The split: shared part and per-chain part

In `packages/connectors-verified/src/chain/`:

| File          | Holds                                                                                                                                                                                                                                                                                                     | Written                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `shared.ts`   | the outcome type (`pass` / `fail` / `unknown` and every reason code), the two-source rule, the 60-second time rule, the comparison with the snapshot, the nonce and its two encodings (§3.4), the per-network transaction-id form check, the evidence object with a typed `chain_specific` part per chain | first, by C3, alone    |
| `port.ts`     | the `chain_read` port (ADR-019 §2.7) with **both** method lists (§3.2, §4) fixed in this first PR                                                                                                                                                                                                         | with `shared.ts`       |
| `evm-base.ts` | Base: logs, pairing, finality, canonical hash (ADR-019 §2.3–2.4), Builder Code read (§4)                                                                                                                                                                                                                  | after shared, parallel |
| `solana.ts`   | Solana: §3                                                                                                                                                                                                                                                                                                | after shared, parallel |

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
  `not_found`.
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
  **outer** instructions, placed after the transfer, whose UTF-8 data is the action's nonce as 64
  lower-case hex (§3.4), and whose only account is the approved wallet as a signer (§3.6.4). Memo
  v1 and memos inside inner instructions do not count. Any other memo data or accounts, no memo, or
  two or more: not bound.
- **Transfers considered:** every `transferChecked` and `transfer` of the SPL Token program, outer
  and inner, whose source is ATA(w) (for `transfer`, which carries no mint, the derived ATA(w) of the
  USDC mint already fixes the mint, so no token-balance lookup is used).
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
  - no transfer from ATA(w) at all → `unbound_transfer`;
  - a failed transaction (`meta.err` not null) → `fail` (§3.6.5).
- **Not bound:** `unknown` `unbound_transfer`, as a foreign nonce on Base.
- **Refund:** any transfer of the mint whose source is ATA(p), to whatever account, →
  `refund_in_transaction` (it fails safe).
- **Overpayment:** the x402 scheme lets a payment be "at least" the amount; Levyrail compares with
  the approved amount exactly, so one unit more is `fail`. The receipt text says the amount differs
  from the approval, not that the payment was invalid for the seller.

### 3.4 The memo and the client

- The x402 SVM `exact` scheme requires the client to include one Memo: the seller's `extra.memo` if
  it set one, otherwise a random value of at least 16 bytes in hex. **Levyrail's memo is that memo:**
  `@levyrail/sdk` and `@levyrail/mcp-server` put the 64-hex nonce where the stock client would put
  its random value, after the transfer, so there is still exactly one memo. They list the wallet as
  the memo's one signer account (§3.6.4), which the stock client never does.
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

### 3.6 Rules for both chains (C4 7737709509, before acceptance)

These rules amend ADR-019 §2.2, §2.3, §2.6, §2.7 and §2.8, and §3.2–§3.5 above. Where they differ
from an earlier sentence, they win.

#### 3.6.1 Amounts (F2, rule 1)

- **EVM:** the `Transfer` log's `value` (a 32-byte word) and every JSON-RPC quantity (hex) are
  parsed to `bigint` only (ADR-019 §2.7).
- **Solana:** `transferChecked` uses `tokenAmount.amount`, and `transfer` uses `amount`. Both are
  the raw integer **string**, parsed to `bigint`. `uiAmount` and `uiAmountString` are never read.
  - A `transferChecked` must also name the approved mint, with the decimals of the closed list (6
    for USDC).
  - A `transferChecked` from ATA(w) with another mint or other decimals is `unknown`
    `source_unusable`.
- An amount that does not parse as an unsigned integer is `source_unusable`, on both chains.

#### 3.6.2 What a reading holds: transfers that matter, refunds (F5)

`ChainReading` (§2) lists **every transfer of the approved asset in the transaction whose source or
destination is the payer's account or the payee's account**, outer and inner. On EVM these are
`Transfer` logs of the approved asset address with `from` or `to` equal to the wallet or `pay_to`.
On Solana they are SPL Token transfers with source or destination equal to ATA(w) or ATA(p).

- **Refund:** any listed transfer whose **source is the payee's account**, on either chain:
  `unknown` `refund_in_transaction`.
- **Other legs:** a transfer from the payer's account to any destination other than the payee's,
  next to the bound one, is `unknown` `split_payment` (terminal). This applies on Base too.
- **Bound transfers:** the transfers the binding selects (§3.6.4). There must be exactly one;
  two or more is `multiple_matches`.

#### 3.6.3 Accounts and owners on Solana (F6)

The adapter derives ATA(w) and ATA(p), with no lookup. It then **cross-checks owners** in the same
`getTransaction` answer: the `owner` and `mint` that `preTokenBalances` and `postTokenBalances`
give for each token account. No other method is used.

- If the owner or mint of ATA(w) or ATA(p) disagrees with the derivation, or is missing for an
  account a listed transfer uses, the result is `source_unusable`.
- A destination that is not ATA(p) but whose owner is `pay_to` is `unknown`
  `unsupported_destination` (terminal). The x402 `exact` scheme pays the payee's ATA.
- A destination owned by anyone else is `fail` (payee).

#### 3.6.4 Binding (F1; and the Base nit)

- **Base:** a transfer is bound when its `AuthorizationUsed` has **both** the approved wallet as
  `authorizer` **and** this action's nonce.
  - This action's nonce used by **another** authorizer is `unknown` `unbound_transfer`, never
    `fail`. The nonce is not secret, so that payment says nothing about this action's wallet.
  - This replaces "a bound transfer … differs in payer → `fail`" in ADR-019 §2.2. Payer can no
    longer differ in a bound transfer.
- **Solana** (finding F1 — blocking — C3): the binding memo of §3.3 must also list **exactly one
  account, the approved wallet, as a signer**. The Memo v2 program requires every listed account
  to have signed.
  - A memo equal to the nonce with no account, another account, or more than one account is not
    bound: `unknown` `unbound_transfer`.
  - The memo is matched by **program id** (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`), never by
    a parsed instruction name.
  - **What the binding proves, and what it does not:** the wallet's own client signed a memo that
    names the wallet and this action's nonce. Only Levyrail's own clients (`@levyrail/sdk`,
    `@levyrail/mcp-server`, `@levyrail/agentkit`) add such a memo. The binding cannot stop a client
    that a seller hands to a buyer from adding one. The integration guide therefore tells users to
    sign only with their own client, never with one a seller supplies. This is a stated residual
    risk for the audit of 23/12.
  - The rule depends on how x402 clients build their memo. It was checked against the stock SVM
    client at `@x402/svm` 2.34.0. A test pins that version and **fails loudly when it changes**,
    so a stock client that starts listing accounts is caught. The rule is then re-checked before
    the pin moves.
  - **Fallback until it is proven on a real network:** a Solana reading that would be `pass` is
    `unknown` `binding_unconfirmed`. The reason is **not terminal**, and the evidence keeps the
    whole normalised reading (§3.6.6). A later rule change can therefore re-judge stored evidence
    without a new chain read.
    - The fallback is lifted only by the PR that adds the recorded vector
      `fixtures/chain/solana-devnet/pass-signer-memo.json` (§5): a signer-listed memo accepted by a
      real facilitator and settled on devnet.
    - C4 is the gate for that PR.

#### 3.6.5 Failed transactions and precedence (F4)

- **A failed transaction:**
  - is `fail` only when its binding is visible and matches. On Solana the message still holds the
    instructions, so §3.6.4 applies.
  - is `unknown` `unbound_transfer` when no binding is visible. On Base a reverted transaction has
    no logs, so it is always this case.
- **Precedence:** when several outcomes apply, the first in this list is the result:
  1. `no_sources`;
  2. `source_unreachable`, `source_unusable`, `sources_disagree`;
  3. `not_found`;
  4. `unsupported_transaction_version`;
  5. `pending_finality`, `finality_timeout`;
  6. `clock_anomaly`;
  7. `unbound_transfer`, `binding_unconfirmed`;
  8. `unsupported_signer`, `unsupported_destination`;
  9. `refund_in_transaction`, `split_payment`, `multiple_matches`;
  10. `fail`;
  11. `pass`.

  A doubt about the reading, or about the binding, therefore never ends as `fail`.

#### 3.6.6 Two sources (F7; amends ADR-019 §2.6)

- The two sources must agree on the **whole normalised `ChainReading`**:
  - found, succeeded, final;
  - the block (hash on Base; slot and blockhash on Solana) and its time;
  - the chain identity;
  - the bound transfers and every listed transfer of §3.6.2.

  Any difference is `sources_disagree`, re-checked.

- One source finds the transaction and the other does not: `sources_disagree`, re-checked until
  `finality_timeout`. It is never `not_found`, and never `pass` on one source.
- The evidence stores, for each source, its label and the SHA-256 of its normalised reading (the
  nit).

#### 3.6.7 The mainnet switch and low limits (F3)

- **`LEVYRAIL_X402_MAINNET`**, `off` (default) or `on`, read by the API and the worker. It covers
  the mainnet networks of the closed list: `eip155:8453` and Solana mainnet. Test networks are not
  affected.
  - **While `off`:** a proposal of `x402.payment` on a mainnet network is refused like a network
    outside the closed list (ADR-009 §2.3: `422 invalid_payload`). The worker makes no read for a
    mainnet `chain_payment`; a check queued before the switch went off ends `unknown`
    `network_disabled` (terminal).
  - The presence of RPC variables no longer decides anything alone.
- **Low limits while mainnet is new:** two operator variables in atomic units:
  `LEVYRAIL_X402_MAINNET_MAX_PAYMENT` (default 1 USDC) and `LEVYRAIL_X402_MAINNET_MAX_DAY` (default
  5 USDC per wallet per day). They cap every org's ADR-009 wallet limits on mainnet: an org's own
  limit can be lower, never higher. ADR-019 §2.5's per-org and per-minute read limits apply
  unchanged.
- Owners:
  - C1: the closed list, the propose refusal and the limit functions;
  - C2: the variables, `render.yaml` and the runbook;
  - C3: the spec text.

#### 3.6.8 Evidence and the port (nits)

- **Evidence:**
  - the Base transaction hash is lower-cased before it is stored or used in the evidence key;
  - Builder Code data records the one source it came from (§4(c));
  - each source's reading digest, as in §3.6.6.
- **Port:** the port keeps one method list per network family. An EVM origin is sent only the
  EVM methods, a Solana origin only `getTransaction` and `getGenesisHash`, and anything else is
  refused.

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
  `chain_specific` (amends ADR-019 §2.8) `builder_codes: { read, present, levyrail_in_s }`. Its
  failure (timeout, an `input` over the bounded-http limit, a malformed suffix) records
  `read: "unavailable"` and never touches the payment result or makes a source unusable. For an
  ERC-4337 or ERC-6492 payment the suffix may not be at the end of the outer input; that reads as
  `present: false`. Never on the public receipt or in the signed payload.
- **(d) Solana:** no Builder Codes; Base only.
- **The code itself** is public. The founder registers it on base.dev; the SDK reads it from a
  constant in the package, never from the agent or the tenant. C3 writes the click steps in the x402
  runbook once this ADR merges.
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
  - `fail`: a bound payment to another payee, and one of one unit more; a reverted Base transaction;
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
  owner, its ATA derived).
- **Added by §3.6:**
  - a memo equal to the nonce with no account, and one with another account (`unbound_transfer`);
  - a signer-listed memo (`binding_unconfirmed` until the recorded vector
    `solana-devnet/pass-signer-memo.json`, then `pass`);
  - a changed `@x402/svm` version (the pin test fails);
  - this nonce used by another authorizer on Base (`unbound_transfer`);
  - a reverted Base transaction (`unbound_transfer`);
  - a `transferChecked` with another mint or other decimals (`source_unusable`);
  - an owner that disagrees in the token balances (`source_unusable`);
  - a non-ATA destination owned by the payee (`unsupported_destination`);
  - a second leg from the payer on Base (`split_payment`);
  - one source that finds the transaction while the other does not (`sources_disagree`);
  - a mainnet check while the switch is off (`network_disabled`);
  - one vector per step of the precedence list where two outcomes apply.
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

1. `shared.ts` and `port.ts` with both method lists, the evidence type and derived vectors (C3),
   right after ADR-019's spec PR; C1's networks list, address forms and limits in parallel.
2. In parallel: `evm-base.ts` (with the Builder Code read) and `solana.ts`, each with its own
   vectors, by two subagents on separate files (C3).
3. SDK and MCP server: nonce (Base), memo (Solana), Levyrail's service code (Base) (C3).
4. Recorded vectors from the staging wallet (C3 with C2), before the debut.

Code starts after the reset of 16/12 14:00.
