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

| Variable                               | Secret | Service     | Meaning (ADR-023)                                                                                             |
| -------------------------------------- | ------ | ----------- | ------------------------------------------------------------------------------------------------------------- |
| `LEVYRAIL_ANCHOR_CHAINS`               | no     | worker only | Comma-separated CAIP-2 ids to anchor on (§5.1).                                                               |
| `LEVYRAIL_ANCHOR_KEY_BASE`             | yes    | worker only | The anchor key of the Base wallet (§5.4). `sync: false`.                                                      |
| `LEVYRAIL_ANCHOR_KEY_SOLANA`           | yes    | worker only | The anchor key of the Solana wallet (§5.4). `sync: false`.                                                    |
| `LEVYRAIL_ANCHOR_MIN_BALANCE_BASE`     | no     | worker only | The balance floor of the Base wallet, in wei, a `bigint` (`^[0-9]{1,30}$`; `0` allowed) (§5.3 item 5).        |
| `LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA`   | no     | worker only | The balance floor of the Solana wallet, in lamports (same rule).                                              |
| `LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE` | no     | worker only | Base fee cap, wei per gas, at least 1: a send whose `maxFeePerGas` would be above it is not made (`fee_cap`). |
| `LEVYRAIL_ANCHOR_CU_PRICE_SOLANA`      | no     | worker only | Solana compute-unit price, micro-lamports per compute unit, 1 to 1,000,000.                                   |
| `LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA`      | no     | worker only | Solana compute-unit limit, 1 to 100,000.                                                                      |
| `LEVYRAIL_ANCHOR_ADDRESSES`            | no     | api, worker | The published addresses (§6): JSON array of `{chain, address, from, until}`. **The same value on both.**      |

`LEVYRAIL_ENV` must be exactly `production`, `staging` or `development` (docs/review-checklist.md §7); an unset or unknown value
turns anchoring off. Only `production` may
anchor on a mainnet, and it may anchor only there; every other environment refuses a mainnet.

| Environment | `LEVYRAIL_ANCHOR_CHAINS`                                                             |
| ----------- | ------------------------------------------------------------------------------------ |
| production  | `eip155:8453,solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`                                |
| staging     | `eip155:84532,solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (Base Sepolia, Solana devnet) |

A refused configuration (a test network in production, a mainnet elsewhere) turns anchoring off, and a floor or fee cap that is unset,
does not parse or is out of range turns off that chain only (ADR-023 §5.3 items 5 and 6). Either way there is a log line and a `/ready` detail, and
nothing falls back to another network. The keys and the floors are on the **worker only**: no other service (API, MCP, migrate,
probe, backup) gets them (rule 16).

The two compute-unit bounds are those of the signer (`MAX_ANCHOR_COMPUTE_UNITS` 100,000 and `MAX_ANCHOR_UNIT_PRICE` 1,000,000): a value
above them turns Solana off with `anchor_chain_off` and `reason=cu_limit_solana` or `reason=cu_price_solana`.

**Provider checklist for the Base sources** (applies once the worker's anchor wiring is released; until then the worker ignores them). Each
source must answer `eth_getTransactionReceipt` with the OP-stack field `l1Fee`. A source without it makes every anchor read unusable, so
nothing is ever recorded as anchored and the attempt goes `unknown` after 24 hours. That fails closed (the fee is stored with the anchor,
ADR-023 §5.3 item 8), but check it when you choose a provider. The sender also needs `eth_chainId`, `eth_getBalance`,
`eth_feeHistory`, `eth_estimateGas`, `eth_sendRawTransaction`, and `eth_getTransactionCount` for the nonce at `finalized` (never `pending`);
the reads use `eth_getTransactionReceipt` and `eth_getBlockByNumber` at `finalized`.

Chain reads use the same sources as the x402 check (`LEVYRAIL_CHAIN_RPC_*`, docs/runbook/x402-chain-sources.md). **No new
variable holds a URL.** `anchored` needs two independent sources to agree; with one usable source an anchor is at best `pending`.

With the Base key in a Coinbase CDP server wallet instead of `LEVYRAIL_ANCHOR_KEY_BASE`, the worker also reads five
variables and the key is never in Render; see `anchor-cdp.md` (ADR-023a). The floor, the cap, the addresses and the
rotation of the address below apply unchanged.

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
   read before go-live, never taken from the ADR or from a provider's page. **A test network does not predict mainnet cost** (gas
   price and, on Base, the L1 data fee differ): use the staging numbers only for the number of sends per day, price them with
   current mainnet fee data, start production with a conservative float, and re-measure in the first production week.
2. **Floor** (`LEVYRAIL_ANCHOR_MIN_BALANCE_BASE` and `_SOLANA`): about 7 days of measured cost, plus the fee cap of one send. Below it the job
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
   Copy the address from the published document or the password manager, never from an explorer, a wallet's history or a message
   (address-poisoning tricks copy the first and last characters), and compare it **in full**. Send a small test amount first and
   check that it arrived at the right address, then send up to the target of §3, never above the cap.
3. Wait for the transfer to be final on the explorer.
4. After the next deferral (at most 6 hours), `anchor_send` reads the balance again and sends. Check that the chain's state of the
   waiting batches left `pending`/`insufficient_funds` _(after the release, through the operator view or the ops read)_.

If the alert repeats within a day of a top-up, the balance is falling faster than the float of §3 assumed: read the fees paid
since the last top-up before topping up again, and look for the key alert of §5 first.

**Log lines of the worker's anchor wiring** (they exist once that wiring is released; the alerts themselves are the `anchor_alert reason=…` lines): `anchor_off reason=no_chains|levyrail_env|chains_malformed|test_network_in_production|mainnet_outside_production`;
`anchor_chain_off chain=… reason=…` (one chain off; the reasons include `two_sources_needed`, `cu_limit_solana` and `cu_price_solana`); `anchor_source_refused chain=… variable=… label=… problem=malformed|not_https|same_label|same_host`
(a read source that is refused, so a chain may have fewer than two); `anchor_chain_on chain=…`; `anchor_job_error kind=… error=<class> [SQLSTATE]`.

## 5. Base anchor `unknown`, or the key alert `nonce_consumed`

All of this is a person's decision, never the worker's (ADR-023 §5.3 item 4, rule 5). Rule 5 applies in full: **never resend a
transaction whose outcome is unknown** except by the steps below.

**What the worker does on its own:**

- Reads only, with the backoff of ADR-019 §2.5, by the recorded hash.
- A transaction not seen 24 hours after the attempt was recorded becomes `unknown`. While one Base anchor is `unknown`, later Base
  sends wait; their batches stay `pending` on Base and Solana is not affected.
- Before a send, the worker reads the nonce at `finalized` from both sources; if it is above the nonce Levyrail would use, the
  attempt is refused, a **key alert** is raised and `nonce_consumed` is recorded (`anchor_key_nonce_ahead`, ADR-023 §5.3 item 7).
- Both sources show the address's nonce at `finalized` above the recorded nonce of an attempt, and no hash Levyrail recorded on that
  nonce is in a block: `failed` with reason `nonce_consumed` and a **key alert**. Only the anchor key can use that nonce, so treat it as
  possible key compromise (§5.2 of this runbook). No later Base send happens until a person clears it.

### 5.1 An `unknown` Base anchor

1. Read the address's nonce at `finalized` from two independent block explorers. Do not handle the chain read sources' URLs by
   hand: they are secrets.
2. Look up **every** hash recorded for that nonce on a block explorer. If one is included and final, reconciliation will mark it
   `anchored` on its next read; do nothing else.
   If one is included but not final yet, wait. If the nonce at `finalized` **has** moved past the recorded nonce and none of the
   recorded hashes is in a block, stop here and follow §5.2: the nonce was used by something else.
3. If none is included and the nonce at `finalized` has **not** moved past the recorded nonce, the transaction is still pending or
   dropped. A person may then do one of three things, and only these three:
   - **Rebroadcast the same recorded raw bytes** with the ops script. It records an event (`manual_rebroadcast`) with the person's
     name.
   - If the transaction is stuck below the base fee, rebroadcasting does not move it. Sign a **replacement with the same nonce and a
     higher fee** with the ops script. It records a new attempt row on that nonce **before** it is sent (`manual_replacement`).
   - If the anchor is not to be sent at all, **cancel** it:
     sign, with the ops script, a transaction **from the anchor address to itself, on the same nonce, with value 0 and no data**, and
     a higher fee. It is recorded the same way as a replacement (`manual_replacement`), **before** it is sent. Nothing else counts as
     a cancel: a replacement with another recipient, a value, data or another nonce is not read as used, and its attempt stays `unknown`
     for a person (ADR-023 §6.1).
4. After a replacement, reconciliation reads every recorded hash of that nonce. Whichever lands is `anchored`; the nonce makes sure
   at most one can land.
   **After a cancel**, reconciliation reads it as final once both sources agree on it, whether it succeeded or reverted. The nonce
   is used and no record landed, so the attempt ends `failed` with reason `nonce_consumed`, and the key alert of §5.2 is raised:
   Levyrail cannot tell a person's own cancel from someone else's transaction, and later Base sends from that address wait until the
   alert is cleared. Compare the hash of the transaction that used the nonce with the hash you recorded for the cancel. **Only if it
   is the same transaction**, clear the alert (§5.2 step 5, `clear_key_alert`, with your name). If it differs, it is not your
   cancel: do not clear the alert, and follow §5.2 from step 1.
5. Never sign a transaction with a different nonce by hand, never send from the wallet with a wallet application while an anchor
   is `sent` or `unknown`, and never edit the tables. The ops script is the only way (§8).

### 5.2 The key alert (`nonce_consumed`)

1. Do **not** clear the alert yet. The nonce was used by something Levyrail did not record, so assume someone else holds the key.
2. Compare the wallet's recent outgoing transactions on the explorer with what Levyrail recorded.
   **Moving the remaining float is a decision for the maintainer, and ADR-023 does not cover it**: it needs the possibly
   compromised key in some tool, and a Base transfer uses a nonce Levyrail did not record. While the alert is uncleared Levyrail
   records no new Base attempt, so it cannot collide with one; first check that no earlier Base attempt of that address is `sent`
   or `unknown`. The way to do it is open (§8); the float is small by design (§3), so leaving it in place is a valid choice.
3. Follow §6 (rotation) for that chain. An attacker with the key can write records from Levyrail's address and spend the float, but
   cannot make a forged receipt pass: the signature of the receipt is checked separately (ADR-023 §5.4).
4. **One compromise of the worker yields the anchor keys and the receipt-signing key together** (ADR-023 §8 item 2). Treat the
   receipt key as possibly leaked as well and follow docs/runbook/receipt-signing-keys.md §5, where the `untrusted_from` value you
   give decides which anchored receipts are still trusted.
5. Only when the cause is understood: clear the alert with the ops function `record_anchor_manual` (action `clear_key_alert`),
   recorded with the person's name. Later Base sends then resume. After a rotation (§6) the new address is not blocked by the old
   address's alert.

Do not put details of an incident in a public issue or a pull request: write an identifier, a severity and an owner only.

## 6. Rotation and the published addresses

The addresses are published at `GET /.well-known/levyrail-anchor-addresses.json` (no credential, `Cache-Control: public,
max-age=300`): `issuer`, and per chain its CAIP-2 id, the address, `from` and `until`. The same list is in the API spec document
and the libraries' README, which never fetch it on their own.

The list is **`LEVYRAIL_ANCHOR_ADDRESSES`**, a JSON array, **the same value on `levyrail-api` and `levyrail-worker`** (ADR-023 §5.4). One
entry per address ever used:

```json
[
  { "chain": "eip155:8453", "address": "0x…", "from": "2027-01-05T00:00:00.000Z", "until": null },
  {
    "chain": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "address": "…",
    "from": "2027-01-05T00:00:00.000Z",
    "until": null
  }
]
```

Checked by the API when it starts (a list that breaks one is refused whole: the route answers 503 with `Retry-After: 300` and the log has
one line with a reason word, never a value):

- One chain's windows never overlap, and at most one entry per chain has `until: null` (the open one).
- The address is of the chain's family (`0x` plus 40 lower-case hex digits on Base; base58 on Solana), `until` is after `from`, and
  times are RFC 3339 in UTC with a `Z`.
- **Production names mainnets only; staging and development name test networks only.** A list of the wrong kind is refused.

Procedure (nothing checks it, so you do):

- **Never delete an entry; close it with `until`.** A receipt anchored from a retired address must stay explainable. The API holds no
  earlier list, so a deleted entry is served as if it had never existed.
- The same text on both services.

Worker check (C1's worker PR; **until it is merged the worker does not read this variable**, so nothing yet stops it anchoring from an
address that is not in the list): the worker anchors on a chain only when the address derived from its key equals that chain's open
entry; if they differ, anchoring on that chain stays off and the log names the chain, never an address.

A `503` with `Retry-After: 300` means the list is unset or refused. A `503` with `Retry-After: 5` is the per-IP limiter or the start-up
role check, not the list.

### 6.1 First entry (per chain, before go-live)

1. Create the wallet and key (§2) and note the **address** only (the address is public; the key never leaves the password manager and the
   worker's variable).
2. Render → `levyrail-api` → _Environment_ → `LEVYRAIL_ANCHOR_ADDRESSES`: enter the JSON array with one open entry per chain, `from` = the
   moment you start anchoring from this address (UTC, RFC 3339 with a `Z`).
3. Enter **exactly the same text** in `levyrail-worker` → _Environment_ → `LEVYRAIL_ANCHOR_ADDRESSES`.
4. _Save only_ on both, then _Deploy a specific commit_ `<SHA>` on both (API first, then the worker).
5. Check: `curl -s https://<api origin>/.well-known/levyrail-anchor-addresses.json` returns the list with the right `issuer` and
   `Cache-Control: public, max-age=300`. A 503 with `Retry-After: 300` means the list was refused: read the one log line of `levyrail-api` (a reason word) and
   fix the text.

### 6.2 To move to a new address (a leaked key, or a planned change)

1. Create the new wallet and key (§2). Fund it to the target of §3.
2. First make sure no anchor from the old address is still `sent` or `unknown` (§5.1): a record that lands after `until` is verified as
   `wrong_sender`, although it is genuine. For a leaked key there is no time to wait; say so in the record of the incident.
3. Edit the list on **both** services at the same time: set the old entry's `until` to the moment the worker stops using the old key,
   and no later; add the new entry with `from` equal to that same moment and `until: null`. Do not remove the old entry.
4. Replace `LEVYRAIL_ANCHOR_KEY_<CHAIN>` on the worker. _Save only_ on both services, _Deploy a specific commit_ on both, then check
   `/ready` and the document as in §6.1 step 5. Readers may see the old document for up to 5 minutes (`max-age=300`).
5. Remove the old key from the password manager only after the old address has no pending anchor. The old address stays in the list.

## 7. Go-live (production)

- [ ] `LEVYRAIL_ENV=production`, the floors and the fee caps are set on the production worker, and the worker PR that reads them (ADR-023 §10 PR 4) is deployed. The `render.yaml` entries exist (all `sync: false`, worker only), but the worker does not read them until that PR is merged.
- [ ] Two independent chain read sources per network are configured and healthy (docs/runbook/x402-chain-sources.md).
- [ ] Staging has anchored on Base Sepolia and Solana devnet for **a week without an `unknown`** (ADR-023 §10).
- [ ] The cost per day is measured and the three numbers of §3 are written down and approved by the maintainer.
- [ ] Both production wallets exist, are funded to the target, and their addresses are published (§6).
- [ ] The backup window of §9 is re-read from the dashboard for the production database and the page is updated.
- [ ] The maintainer has given the go-ahead for mainnet. Nobody else can.
- [ ] After the first production anchors, check one proof end to end with the libraries (`verifyReceiptAnchors`) against an explorer or
      an RPC of your own (not Levyrail's two sources), and read the fee of each transaction from `fee_paid`.

## 8. Not fixed yet (to be defined; this page is updated in the same PR)

- Where the addresses document is stored and how a rotation is entered (C2's route PR, once C3's contract is merged).
- The format of `LEVYRAIL_ANCHOR_KEY_*` and the key-generation commands (C1).
- The ops role and script that call `record_anchor_manual` (actions `clear_key_alert`, rebroadcast, replacement), and the exact read
  of `receipt_anchor_attempts` (C1, ADR-023 §6).
- How the maintainer sweeps or moves a float safely (§5.2).

## 9. Backup window for erased salts (ADR-023 §6)

An erased org's salts are deleted from the live database at once; a copy stays in a backup until that backup expires. The window,
as read from the Render dashboard and Render's documentation (https://render.com/docs/postgresql-backups) on 17/12/2026 (workspace
plan Hobby, one database `levyrail-db`; re-read it for the production database, see §7):

| Copy                                                | Kept                        | Source                                                        |
| --------------------------------------------------- | --------------------------- | ------------------------------------------------------------- |
| Point-in-time recovery of `levyrail-db`             | 3 days                      | Render, Hobby plan                                            |
| Logical backups (exports made by hand in Render)    | 7 days                      | Render, "regardless of your workspace plan"                   |
| `levyrail-backup` job (encrypted dumps, own bucket) | none while it has never run | Render dashboard, 17/12/2026: the job is suspended; see below |

The dashboard reading (exports made by hand) is what holds today; it supersedes the "daily backups" of `docs/lev-005/deploy-spec.md`
§5 until the dashboard shows otherwise.

So the longest copy Render keeps is **7 days**, and the claim "Levyrail can no longer prove it" holds 7 days after an erasure.

**If the `levyrail-backup` job runs** (`render.yaml` defines it as an ordinary cron, so a production blueprint creates it active; it
only fails today because its `BACKUP_*` values are not set): its defaults keep 14 daily and 8 weekly dumps (the oldest about 56 days),
which is longer than the 30-day target of `docs/lev-010/spec-erasure.md` §7 (D2). Before the job is resumed, or its `BACKUP_*` values
are filled in, on any environment, set `BACKUP_KEEP_WEEKLY=4` (the script accepts 4 as the minimum; `BACKUP_KEEP_DAILY` stays at 28
or below, the default is 14): the oldest dump is then at most 28 days old, **while the job succeeds every night**. A failed run
prunes nothing (the script prunes only after an upload), and a suspended job leaves its dumps in the bucket: the maintainer then
deletes copies older than 28 days by hand. Putting `BACKUP_KEEP_WEEKLY: "4"` in `render.yaml` is a separate `core` change.

Any downloaded export or dump made outside the job (for example a `drill.sh` file) is deleted by the maintainer within the same
window. After a restore from a backup, re-apply the erasures made after that backup before the service opens again
(`docs/lev-010/spec-erasure.md` §7; keep the person id and date of each erasure outside the database, as it asks, because a restored
`erasure_requests` table lacks the later rows).

The privacy text on the site does not state a backup window yet; the number written there must be the one of this section, once the
production database is read.
