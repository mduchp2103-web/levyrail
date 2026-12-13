# ADR-019a — x402 on chain: the shared part, Solana, test vectors and Base Builder Codes

- Status: **Proposed** (before the debut; coordinator 7659876630 point 3 and 7662879375)
- Date: 2026-12-13
- Ticket: x402 on-chain verification · hard rules 1, 2, 6, 10 and 16
- Follows: **ADR-019** (#1321, the Base decision). Everything in ADR-019 holds for Solana unless
  this ADR says otherwise; section numbers below refer to ADR-019 where marked.
- Amends: ADR-009 §2.3 (the closed list gains Solana mainnet and devnet with USDC; C1's list).
- Owner of the code that follows: as ADR-019 §6. The shared part and each chain's part are separate
  files, so Base and Solana can be written in parallel without touching the same file (§2).

## 1. Context

The coordinator moved Solana from "after Base" to "in parallel with Base" (7659876630), asked for
real test vectors on both chains, and added Base Builder Codes, a condition of the Base Builder
Grants (7662879375). ADR-019 left three things for this ADR: how Solana reads a transfer and binds
it to an action, how the code is split, and the vectors.

## 2. The split: shared part and per-chain part

In `packages/connectors-verified/src/chain/`:

| File               | Holds                                                                                                                                                                                                                                               | Written                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `shared.ts`        | the outcome type (`pass` / `fail` / `unknown` + reason codes of ADR-019 §2.2), the two-source rule (§2.6), the 60-second time rule (§2.4), the comparison with the snapshot, the nonce encoding, the evidence object, the per-chain interface below | first, by C3, alone    |
| `port.ts` addition | the `chain_read` port (ADR-019 §2.7): origins from the environment, method allowlist **per chain**, no redirect, bounded reads                                                                                                                      | with `shared.ts`       |
| `evm-base.ts`      | Base: logs, pairing, finality, canonical hash (ADR-019 §2.3–2.4)                                                                                                                                                                                    | after shared, parallel |
| `solana.ts`        | Solana: §3 below                                                                                                                                                                                                                                    | after shared, parallel |

The per-chain interface: `readPayment(port, network, txRef) → ChainReading`, where `ChainReading`
is the chain-neutral record `shared.ts` judges (found, succeeded, final, block id and time, the
list of transfers of the asset with payer, payee, amount and the binding found, refunds, the
source's chain identity). A chain file never decides `pass`; `shared.ts` does, once, for both. The
re-check job and the database changes of ADR-019 §2.5 are chain-neutral and unchanged.

## 3. Solana

### 3.1 Networks and asset

- Mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` and devnet
  `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (CAIP-2: the first 32 characters of the genesis hash),
  each with its USDC mint only, SPL Token program (classic). The mint addresses come from Circle's
  published list and are checked against it in the PR that adds them (C1's list). Devnet is
  `testnet` (ADR-019 §2.9: not signed, not publishable, "test network").
- Addresses are base58 and compared exactly (no case folding, unlike EVM). `pay_to` and `wallet`
  are owner addresses, as in the x402 SVM `exact` scheme.

### 3.2 Reading the transfer (C4 7652946352 point 2: instructions, not balances)

One method for the payment, `getTransaction(signature, { commitment: "finalized", encoding:
"jsonParsed", maxSupportedTransactionVersion: 0 })`, and `getGenesisHash` for the network check.
Nothing else; nothing that sends or signs (`sendTransaction`, `requestAirdrop`, `simulateTransaction`
are refused by the port).

- **Final:** the answer at commitment `finalized` exists. Not found at `finalized` is `not_found`
  within the first hour (it may still be confirming) and terminal after it, as on Base.
- **Succeeded:** `meta.err` is `null`; otherwise, with a bound transfer, `fail`.
- **Transfers:** every `transferChecked` and `transfer` of the SPL Token program, in the outer
  instructions **and** in `meta.innerInstructions`, whose mint is the approved asset (for `transfer`,
  which carries no mint, the source account's mint from the token balances). For each:
  - payer = the instruction's `authority` (the owner who signed; the facilitator is only the fee
    payer);
  - payee check = the `destination` equals the associated token account of the approved `pay_to`
    for this mint, **derived** by the adapter (no RPC answer is trusted for it);
  - amount = the instruction's raw integer amount, as `bigint` (rule 1).
- **Exactly one** transfer must match payer → payee; two or more is `multiple_matches`; any transfer
  of the mint from the payee's account back to the payer's is `refund_in_transaction`. Net pre/post
  balances are never used for the decision.
- Token-2022 and any other program are ignored: a transfer through them binds nothing.

### 3.3 Binding (ADR-019 §2.3)

- The x402 SVM `exact` scheme allows an optional Memo instruction, and when the seller's
  requirements carry `extra.memo` the facilitator requires exactly one Memo whose data equals it.
- **Levyrail's binding:** the payment carries exactly one Memo instruction (SPL Memo program) whose
  UTF-8 data is `levyrail:` followed by the action's nonce as 64 lower-case hex. `@levyrail/sdk` and
  `@levyrail/mcp-server` add it for the agent.
- **When the seller sets its own `extra.memo`**, the payment cannot carry a second Memo, so it is
  not bound: `unknown` `unbound_transfer`, never `VERIFIED` and never `FAILED`. The integration
  guide says so.
- A memo with another value, or none, is `unbound_transfer`, as a foreign nonce on Base.

### 3.4 Time, sources, evidence

- Time: `blockTime` (seconds) against `payment_nonce_at` with ADR-019's 60-second rule; a `null`
  `blockTime` is `unknown` `clock_anomaly`.
- Two independent sources (ADR-019 §2.6), each checked with `getGenesisHash` against the network;
  they must agree on the slot and the matched transfer. Variables `LEVYRAIL_CHAIN_RPC_SOLANA_1`,
  `_2`, `_SOLANA_DEVNET_1`, `_2`; the public `api.mainnet-beta.solana.com` endpoint is for staging
  only (rate-limited).
- Evidence: as ADR-019 §2.8 with the signature for the tx hash, the slot for the block, and the
  instruction's position (outer index, inner index) for the log index; the per-org evidence key uses
  `provider` `solana` and `object_id` = network + signature + position.

## 4. Base Builder Codes (coordinator 7662879375)

Builder Codes (ERC-8021, Schema 2) are codes registered on base.dev and appended as a suffix to the
calldata of a Base transaction. In x402 the facilitator sends the settlement transaction, so it is
the facilitator that appends the codes it was given, through the x402 `builder-code` extension: the
seller's (app) code from its 402 answer, the client's code from the client, and its own.

Answers to the coordinator's questions:

- **(a) Levyrail's role:** Levyrail does not pay, settle or sell. When the agent pays through
  `@levyrail/sdk` or `@levyrail/mcp-server` (the client side that also sets the nonce of ADR-019
  §2.3), that library passes **Levyrail's Builder Code as the client code**. That is the only place
  Levyrail is attributed, and only when the facilitator supports the extension (CDP's facilitator
  does, on EVM). With another client or a facilitator without the extension, nothing is attributed,
  and nothing claims otherwise.
- **(b) Effect on verification: none.** The suffix is in the calldata, not in the logs; ADR-019
  reads `AuthorizationUsed` and `Transfer` logs only. A test checks that a vector with and without
  a suffix gives the same result.
- **(c) Evidence:** yes, for information only. The Base reading adds `eth_getTransactionByHash` (to
  read the input) to the method list, parses an ERC-8021 suffix if present, and records
  `builder_codes: { present, client_code_is_levyrail }` in the private evidence. It never changes
  the result, is never on the public receipt or the signed payload, and a malformed suffix is
  recorded as `present: false`.
- **(d) Solana:** no Builder Codes; Base only.
- **The code itself** is public (not a secret). The founder registers it on base.dev; the SDK reads
  it from a constant in the package, never from the agent or the tenant. C3 writes the click steps
  in the x402 runbook once this ADR merges.
- **Founders Fuel (7662949635) items 1–3** are confirmed on #278 only when each runs on staging, with
  the SHA, as the coordinator asked.

## 5. Test vectors (both chains)

`packages/connectors-verified/test/fixtures/chain/<network>/<case>.json`: the exact JSON-RPC
answers of each source, recorded once, with the request that produced them and the date. The
adapter tests replay them through a recording fake of `chain_read` that refuses any request not in
the file.

- **Recorded from real test-network transactions** (Base Sepolia, Solana devnet), made with the
  staging wallet (C2's runbook; addresses only in Levyrail, keys with the founder):
  - `pass`: a payment with a Levyrail nonce (and memo), final;
  - `fail`: a bound payment to another payee and one of one unit more; a reverted (Base) or failed
    (Solana) transaction;
  - `unknown`: the same payment read before finality; an unbound payment (no nonce, a client's own
    nonce, a seller memo); two payments in one transaction; a refund in one transaction where the
    chain allows it to be built.
- **Derived from recorded answers** (edited copies, marked so in the file): a source that disagrees
  (another block hash or slot), a wrong chain id or genesis hash, a forged `AuthorizationUsed` from
  another contract, a non-canonical block, a 120-second-earlier block time, a calldata suffix with
  and without Levyrail's code.
- Recording is a manual script, never run in CI; CI only replays. The files hold public chain data
  and no key or RPC URL.

Until the staging wallet exists, the shared part and both chain files are written against derived
vectors; the PR that adds the recorded ones runs before the debut.

## 6. Rejected

- **Balance deltas on Solana** (ADR-019 §3).
- **Trusting the RPC's owner of the destination account:** the associated token account is derived
  instead.
- **Builder Codes in the signed or public receipt:** attribution is not a fact about the payment's
  outcome.
- **Attributing Levyrail when the agent used another client:** it would be a claim Levyrail did not
  earn (rule 10's spirit: public text says only what is true).

## 7. Plan

1. `shared.ts` and the `chain_read` port with derived vectors (C3), right after ADR-019's spec PR.
2. In parallel: `evm-base.ts` (with the Builder Code evidence) and `solana.ts`, each with its own
   vectors, by two subagents on separate files (C3); C1 adds the Solana networks to the closed list.
3. SDK and MCP server: nonce (Base), memo (Solana), Levyrail's Builder Code (Base) (C3).
4. Recorded vectors from the staging wallet (C3 with C2), before the debut.

Code starts after the reset of 16/12 14:00.
