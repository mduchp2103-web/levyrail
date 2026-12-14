# Runbook: anchor wallets and the anchor keys (ADR-023 §5.3, §5.4)

For the maintainer. It covers the two wallets (Base, Solana) that pay for the on-chain anchor records of signed receipts, their
keys, the top-up, the alerts, and the steps for a Base anchor that stays `unknown`. It states what ADR-023 fixes. Where the ADR leaves a
name or an interface open, this page says so in §8 instead of inventing it.

**Status of the code:** nothing of ADR-023 is in the code yet (its PRs 3–5, ADR-023 §10). Until they ship, the worker ignores
every variable below, so doing nothing is safe. Steps marked _(after the release)_ cannot be run before it.

**What these wallets are (rule 10):** Levyrail's own operating money for network fees. They hold no customer funds and are never
shown in a tenant's budget, usage or receipt (ADR-023 §5.3 item 8). An anchor record is a 44-byte message (Base) or a memo
(Solana) sent from the wallet to itself; no contract is deployed.

Rules for every step: a value is entered by hand in the Render dashboard, **Save only**, then _Deploy a specific commit_ (never
_Deploy latest commit_, never Blueprint Sync). A secret goes only into the Render environment or the password manager, never into
chat, a pull request, an issue, a log or a test fixture.

## 1. What is configured

| Variable                              | Secret | Service     | Meaning (ADR-023)                                                                                 |
| ------------------------------------- | ------ | ----------- | ------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_ANCHOR_CHAINS`              | no     | worker      | Comma-separated CAIP-2 ids to anchor on (§5.1). An unset or unknown value turns anchoring off.    |
| `LEVYRAIL_ANCHOR_KEY_BASE`            | yes    | worker only | The anchor key of the Base wallet (§5.4). `sync: false`.                                          |
| `LEVYRAIL_ANCHOR_KEY_SOLANA`          | yes    | worker only | The anchor key of the Solana wallet (§5.4). `sync: false`.                                        |
| `LEVYRAIL_ANCHOR_MIN_BALANCE_<CHAIN>` | no     | worker      | The balance floor of one chain, in its smallest unit (wei, lamports), a decimal integer (§5.3 5). |
| fee caps (names open, §8)             | no     | worker      | Base: max fee per gas. Solana: compute-unit price and limit (§5.3 item 6).                        |

`LEVYRAIL_ENV` must be exactly `production`, `staging` or `development` (docs/review-checklist.md §7). Only `production` may
anchor on a mainnet, and it may anchor only there; every other environment refuses a mainnet.

| Environment | `LEVYRAIL_ANCHOR_CHAINS`                                                             |
| ----------- | ------------------------------------------------------------------------------------ |
| production  | `eip155:8453,solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`                                |
| staging     | `eip155:84532,solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (Base Sepolia, Solana devnet) |

A refused configuration (a test network in production, a mainnet elsewhere, a floor or fee cap that does not parse) turns
anchoring off, with a log line and a `/ready` detail. It never falls back to another network. The keys and the floors are on the
**worker only**: the API, MCP and migrate services do not get them (rule 16).

Chain reads use the same sources as the x402 check (`LEVYRAIL_CHAIN_RPC_*`, docs/runbook/x402-chain-sources.md). **No new
variable holds a URL.** `anchored` needs two independent sources to agree; with one usable source an anchor is at best `pending`.

## 2. Create the wallets and the keys

- Use a **separate key per chain**, separate from the receipt-signing key (docs/runbook/receipt-signing-keys.md) and from every
  wallet or key that touches a customer.
- Create the keys on the maintainer's own machine. **Keep each private key only in the password manager and in the worker's Render
  environment.** Staging and production use different wallets; never fund a staging wallet from a mainnet wallet, and never copy
  a production key to staging.
- The **public address** of each wallet is not a secret. It is published (§6) and handed to the session that writes the addresses
  document.
- The exact format of `LEVYRAIL_ANCHOR_KEY_*` and the generation commands are fixed by the worker PR (§8). This page adds them
  then, tested, as the receipt-key runbook does.

## 3. The float: target, floor, cap

ADR-023 asks this runbook for "target and cap". Proposed defaults, to be confirmed by maintainer approval before go-live:

1. **Measure first.** Run on staging for the week of §7 and read the cost per day from `receipt_anchor_attempts.fee_paid` (ADR-023
   §6, read as the ops role). The ADR gives no figure on purpose: "a few cents a day" is its expectation, and the real number is
   read before go-live, never taken from the ADR or from a provider's page.
2. **Floor** (`LEVYRAIL_ANCHOR_MIN_BALANCE_<CHAIN>`): about 7 days of measured cost, plus the fee cap of one send. Below it the job
   does not send (§4).
3. **Target after a top-up:** about 30 days of measured cost.
4. **Cap:** about 60 days of measured cost. Do not hold more in an online wallet than the cap; the wallet is an operating float, not
   a treasury.
5. Write the three numbers, per chain, in the password manager next to the key, with the date they were measured.

## 4. Top up (alert `anchor_wallet_low`)

When the balance is below the floor, `anchor_send` does **not** send: the chain's state stays `pending` with reason
`insufficient_funds`, the alert `anchor_wallet_low` is raised, and the job is deferred by 6 hours. Nothing is lost; a later
attempt follows once the balance is back above the floor. Solana is not affected by a low Base wallet and the reverse.

1. Read the balance of the published address on a block explorer of that network (not from the worker's logs).
2. Send the native token (ETH on Base, SOL on Solana) from the maintainer's own funding source to the **published address only**.
   Check the first and last characters of the address against §6 before confirming. Send up to the target of §3, never above the
   cap.
3. Wait for the transfer to be final on the explorer.
4. After the next deferral (at most 6 hours), `anchor_send` reads the balance again and sends. Check that the chain's state of the
   waiting batches left `pending`/`insufficient_funds` _(after the release, through the operator view or the ops read)_.

If the alert repeats within a day of a top-up, the balance is falling faster than the float of §3 assumed: read the fees paid
since the last top-up before topping up again, and look for the key alert of §5 first.

## 5. Base anchor `unknown`, or the key alert `nonce_consumed`

All of this is a person's decision, never the worker's (ADR-023 §5.3 item 4, rule 5). Rule 5 applies in full: **never resend a
transaction whose outcome is unknown** except by the steps below.

**What the worker does on its own:**

- Reads only, with the backoff of ADR-019 §2.5, by the recorded hash.
- A transaction not seen 24 hours after the attempt was recorded becomes `unknown`. While one Base anchor is `unknown`, later Base
  sends wait; their batches stay `pending` on Base and Solana is not affected.
- Both sources show the address's nonce at `finalized` above the recorded nonce, and no hash Levyrail recorded on that nonce is in
  a block: `failed` with reason `nonce_consumed` and a **key alert**. Only the anchor key can use that nonce, so treat it as
  possible key compromise (§5.2). No later Base send happens until a person clears it.

### 5.1 An `unknown` Base anchor

1. Read the address's nonce at `finalized` from both chain read sources of that network, or from two independent explorers.
2. Look up **every** hash recorded for that nonce on a block explorer. If one is included and final, reconciliation will mark it
   `anchored` on its next read; do nothing else.
3. If none is included and the nonce at `finalized` has **not** moved past the recorded nonce, the transaction is still pending or
   dropped. A person may then do one of two things, and only these two:
   - **Rebroadcast the same recorded raw bytes** with the ops script. It records an event (`manual_rebroadcast`) with the person's
     name.
   - If the transaction is stuck below the base fee, rebroadcasting does not move it. Sign a **replacement with the same nonce and a
     higher fee** with the ops script. It records a new attempt row on that nonce **before** it is sent (`manual_replacement`).
4. After a replacement, reconciliation reads every recorded hash of that nonce. Whichever lands is `anchored`; the nonce makes sure
   at most one can land.
5. Never sign a transaction with a different nonce by hand, never send from the wallet with a wallet application, and never edit
   the tables. The ops script is the only way (§8).

### 5.2 The key alert (`nonce_consumed`)

1. Do **not** clear the alert yet. The nonce was used by something Levyrail did not record, so assume someone else holds the key.
2. Compare the wallet's recent outgoing transactions on the explorer with what Levyrail recorded. Move the remaining float to a
   new wallet of the maintainer's own.
3. Follow §6 (rotation) for that chain. An attacker with the key can write records from Levyrail's address and spend the float, but
   cannot make a forged receipt pass: the signature of the receipt is checked separately (ADR-023 §5.4).
4. Only when the cause is understood: clear the alert with the ops function `record_anchor_manual` (action `clear_key_alert`),
   recorded with the person's name. Later Base sends then resume.

Do not put details of an incident in a public issue or a pull request: write an identifier, a severity and an owner only.

## 6. Rotation and the published addresses

The addresses are published at `GET /.well-known/levyrail-anchor-addresses.json` (no credential, `Cache-Control: public,
max-age=300`): `issuer`, and per chain its CAIP-2 id, the address, `from` and `until`. The same list is in the API spec document
and the libraries' README, which never fetch it on their own.

To move to a new address (a leaked key, or a planned change):

1. Create the new wallet and key (§2). Fund it to the target of §3.
2. Publish the new address with a `from` date, and set the old one's `until` date. Records sent from the old address after `until`
   are verified as `wrong_sender`, so choose `until` as the moment the worker stops using the old key, and no later.
3. Replace `LEVYRAIL_ANCHOR_KEY_<CHAIN>` on the worker (Save only, deploy a specific commit), then check `/ready`.
4. Remove the old key from the password manager only after the old address has no pending anchor.
5. Where the addresses document is stored, and how a new entry is added, is fixed by the route PR (§8).

## 7. Go-live (production)

- [ ] Two independent chain read sources per network are configured and healthy (docs/runbook/x402-chain-sources.md).
- [ ] Staging has anchored on Base Sepolia and Solana devnet for **a week without an `unknown`** (ADR-023 §10).
- [ ] The cost per day is measured and the three numbers of §3 are written down and approved by the maintainer.
- [ ] Both production wallets exist, are funded to the target, and their addresses are published (§6).
- [ ] The maintainer has given the go-ahead for mainnet. Nobody else can.
- [ ] After the first production anchors, check one proof end to end with the libraries (`verifyReceiptAnchors`) against the two
      sources, and read the fee of each transaction from `fee_paid`.

## 8. Not fixed yet (to be defined; this page is updated in the same PR)

- Names of the fee-cap variables and their parse rules (C1, worker PR, ADR-023 §5.3 item 6).
- The format of `LEVYRAIL_ANCHOR_KEY_*` and the key-generation commands (C1).
- The ops role and script that call `record_anchor_manual` (actions `clear_key_alert`, rebroadcast, replacement), and the exact read
  of `receipt_anchor_attempts` (C1, ADR-023 §6).
- The suffix `<CHAIN>` of `LEVYRAIL_ANCHOR_MIN_BALANCE_<CHAIN>` (C1).
- Where the addresses document is stored and how a rotation is entered (C2's route PR, once C3's contract is merged).
- The `render.yaml` entries (`sync: false`, worker only) and their test (C2, ADR-023 §10 PR 5).
