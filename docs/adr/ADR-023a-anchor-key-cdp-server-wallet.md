# ADR-023a — The Base anchor key in a CDP server wallet

- Status: **Proposed**
- Date: 2026-12-23
- Ticket: anchoring on Base for the 28/12 deploy (levyrail-ops #4 7991209223, which replaces point 1
  of 7991080259) · hard rules 3, 5, 6, 10 and 16
- Amends ADR-023 §5.3 item 1 (where the Base transaction is signed) and §5.4 (keys, wallets, the
  worker's address check). Nothing else in ADR-023 changes, nor does ADR-035.
- Does not change: the record, the leaves, the tree, the receipt, `anchors[]`, the verifier
  libraries, the published addresses document, the nonce rules, the fee rules, or Solana.
- Owners of what follows:
  - C13: this text;
  - C1: the worker's signer behind the existing seam (§4), with its tests;
  - C2: `render.yaml`, the runbook and the maintainer's steps in the CDP portal (§6), checked by C13;
  - gates: C9 for the text, C4 for the core (the worker PR and `render.yaml`).

## 1. Context

ADR-023 §5.4 keeps one secp256k1 key per chain as a worker secret (`LEVYRAIL_ANCHOR_KEY_BASE`),
and the worker signs each Base anchor transaction locally (§5.3 item 1). The maintainer wants the
Base anchor address to be a **CDP server wallet** account from its first transaction, so that one
address carries the whole history and the key is held by Coinbase's service, not by Levyrail.

What CDP's own documentation says, read through a web search on 23/12. This session cannot open
`docs.cdp.coinbase.com`, so each point is **to be confirmed in the CDP portal** before go-live
(§7):

- **Custody.** Account keys are kept encrypted and used only inside a trusted execution environment
  (AWS Nitro Enclaves). The plaintext key never leaves it.
- **Two credentials.** A request is authenticated with the project's **API key**, and every signing
  call also needs the **wallet secret** (a P-256 key). One wallet secret covers **every account of
  the project**, on EVM and on Solana.
- **Rotation.** The wallet secret can be rotated in the portal. Rotating it does not change any
  account's address.
- **Policies.** A policy can accept or reject a request by rules. For `signEvmTransaction` the
  rules can test the destination address (`evmAddress`) and the value (`ethValue`). A request that
  matches no `accept` rule is rejected (`no_rule_matched`).

## 2. Decision in one paragraph

The worker keeps building the Base transaction itself, with the nonce from the database and the
fee limits of ADR-023 §5.3, and asks CDP only to **sign** it (`signEvmTransaction`). It never asks
CDP to send. It records the signed bytes exactly as today, then broadcasts them through its own
`_1` source. So rule 5 and the reconciliation of ADR-023 §5.3 items 2–4 are unchanged. The CDP
account lives in a **CDP project used for anchoring only**. A policy on that account accepts only a
transaction to the account itself with value 0, and rejects everything else. The address is
published as today. Verifiers never contact CDP and learn nothing new. The local key stays possible
by configuration, for staging, development and a fallback.

## 3. What CDP is asked to do

- **Sign only.** One call per attempt: `signEvmTransaction` on the anchor account, with the
  unsigned EIP-1559 transaction the worker built. The transaction has:
  - `chainId` 8453 (Base) or 84532 (Base Sepolia);
  - `from` = `to` = the anchor address;
  - `value` 0;
  - `data` the record of ADR-023 §5.1, and later the ADR-035 suffix;
  - the nonce from the database;
  - the gas limit and fees of the current code.
- **Checked before recording (rule 6, the worker's own reads).** The worker parses the signed
  transaction it gets back and records it only when all of these hold. Otherwise the attempt is
  not recorded, nothing is sent, and the job reports `signer_mismatch`:
  - the recovered sender is the anchor address;
  - every field above equals what it asked for;
  - its hash is the hash of those bytes.
- **Never `sendEvmTransaction`.** A send by CDP would be a second path that the database's nonce and
  attempt rules do not see, and CDP would pick the nonce. With sign only, the database stays the
  only place a nonce is allocated (ADR-023 §5.3 item 7).
- **A sign call that errors or times out** records nothing and sends nothing. The job is deferred
  with the backoff of ADR-019 §2.5, and the next try asks for a signature again with the **same
  nonce**.
  - Two signatures of one nonce can exist then. Only the one recorded is ever broadcast by Levyrail.
  - If an unrecorded one were broadcast by someone else, the nonce check of ADR-023 §5.3 item 4
    finds a used nonce with no recorded hash: `nonce_consumed`, a key alert, and a person decides.
  - Nothing new is needed for that case.
- **Policy refusal.** A `no_rule_matched` or `policy_violation` answer is a configuration fault. The
  attempt is not recorded, an alert `anchor_signer_refused` is raised, and the Base job is deferred
  by 6 hours, as for `insufficient_funds`. It is never retried with other fields.

## 4. The worker (C1)

- **The seam.** `anchor-base.ts` signs through one function (`sign(record, nonce)`). It gains two
  implementations, chosen by `LEVYRAIL_ANCHOR_SIGNER_BASE`:
  - `local` (today's, from `LEVYRAIL_ANCHOR_KEY_BASE`);
  - `cdp`.

  Any other value, or a missing variable that the chosen signer needs, turns Base anchoring off
  with a note, as in ADR-023 §5.1. There is no fallback from one signer to the other.

- **The address check (amends ADR-023 §5.4 point 2).**
  - **With `cdp`:** at start-up the worker reads the account's address from CDP by its configured
    address. Base anchoring is on only when that address equals the open entry of
    `LEVYRAIL_ANCHOR_ADDRESSES` for the chain, and CDP confirms the account exists in the project.
  - **With `local`:** the address is derived from the key, as today.
  - Either way, a mismatch turns Base off, and the note names the chain only.
- **Variables** (worker only, `sync: false`, never logged, never in a row or an event, as ADR-019
  §2.6):
  - `LEVYRAIL_ANCHOR_SIGNER_BASE`;
  - `LEVYRAIL_ANCHOR_CDP_API_KEY_ID`;
  - `LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET`;
  - `LEVYRAIL_ANCHOR_CDP_WALLET_SECRET`;
  - `LEVYRAIL_ANCHOR_CDP_ADDRESS` (public; equal to the open entry).

  With `cdp`, `LEVYRAIL_ANCHOR_KEY_BASE` is unset in that environment.

- **The call.** Through `bounded-http` with a 15 s timeout, no redirect, a capped body, and one
  origin (CDP's API host, added to the worker's allowed hosts). The CDP SDK may be used if it can
  be held to those limits; that is C1's choice, gated by C4.
- **Unchanged:**
  - the balance floor and the fee cap (read from Levyrail's own sources, never from CDP);
  - the one-live-attempt rule;
  - the nonce allocation;
  - rule 7's fee record;
  - the `anchor_send` port's guard that refuses any transaction that is not an anchor record.
- **Tests (written first, a fake CDP, two batches on two days):**
  - CDP down, and CDP slow past the timeout: nothing recorded, nothing sent, the job deferred, and
    the same nonce on the next try;
  - CDP refuses by policy: an alert, no attempt, deferred 6 hours;
  - CDP answers twice for one request, or returns a transaction with another nonce, value, `to`,
    `data` or chain id: `signer_mismatch`, nothing recorded;
  - CDP returns a transaction signed by another address: `signer_mismatch`;
  - a sign that timed out, then succeeds: one attempt recorded, one broadcast;
  - **never two sends for one day:** a second job for the same batch while one attempt is live is
    refused by the database (ADR-023 §5.3 item 7) with the CDP signer too;
  - the configured address differs from the published open entry: Base off;
  - no CDP credential or URL appears in any log line, row, event or `/ready` note.

## 5. Leaks, and what each one allows

The harm of any leak is bounded the same way as in ADR-023 §5.4:

- The receipt's Ed25519 signature is separate, so no anchor can make a forged receipt pass.
- The wallet holds a small float only (runbook §3).

| What leaks                               | What it allows                                                                                                                                                                                                                                 | Response                                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| The API key alone                        | No signature (signing needs the wallet secret). Reading the project's accounts. If that key may manage policies (§7 item 3), changing the policy, which matters only together with the wallet secret                                           | Delete the key in the portal and make a new one                                                                         |
| The wallet secret alone                  | Nothing without an API key of the project                                                                                                                                                                                                      | Rotate the wallet secret in the portal                                                                                  |
| Both                                     | Signing within the policy: transactions to the anchor address itself with value 0. That means records from Levyrail's address and the float spent on gas, not a transfer out. If the API key may change policies, anything, the float included | Both of the above, then move to a new address (runbook §6.2) if any transaction was signed that Levyrail did not record |
| Coinbase's service itself is compromised | Signing anything with the account. This is the custody trade-off of using a provider                                                                                                                                                           | Move to a new address (runbook §6.2), on CDP or a local key                                                             |

- **Detection is unchanged.** A transaction from the anchor address that Levyrail did not record
  uses a nonce, so the next attempt's nonce check raises `nonce_consumed` and stops Base sends until
  a person clears it (ADR-023 §5.3 items 4 and 7).
- **One project, anchoring only.** The wallet secret covers every account of its project. So the
  anchor account must be in a CDP project that holds no other account: no x402, demo, AgentKit or
  test wallet. A leak elsewhere then never reaches the anchor key, and the reverse holds too.

## 6. Policy, rotation and publication

- **The policy** (C2's runbook gives the portal steps; C13 checks them). It is attached to the
  anchor account (or the project, which holds only that account):
  - one `accept` rule for `signEvmTransaction`: `evmAddress` (the destination) in `[anchor
address]` and `ethValue` `<=` `0`;
  - a network restriction to Base (or Base Sepolia on staging) where the portal offers one for
    signing;
  - no rule for any other operation, so `sendEvmTransaction`, message, typed-data and hash signing,
    and any transfer are all rejected.

  A policy cannot read the record's bytes: CDP's data rules apply to function calls, and the
  record is not one. So "only our anchor data" is enforced by the worker's guard and by the
  verifiers, not by CDP. The policy limits a leak to self-transactions of value 0.

- **Rotation.**
  - The wallet secret and the API key rotate in the portal without changing the address. The
    worker's variables are updated, then _Deploy a specific commit `<SHA>`_.
  - The **address** does not rotate. Leaving it is the move of runbook §6.2: a new address
    (another CDP account in a new project, or a local key) with a `from` date, and the old entry
    closed with `until`. Entries are never removed.
- **How a verifier learns the address and its dates: unchanged.**
  - `LEVYRAIL_ANCHOR_ADDRESSES` gives the CDP address one open entry per chain, with `from` = the
    first anchor's time. It is served at `/.well-known/levyrail-anchor-addresses.json` and listed in
    the spec and the libraries' README.
  - The libraries take the addresses they trust only from their options (ADR-023 §4.2).
  - Nothing in a receipt or a record says that CDP signed. The page and the docs may say "the
    anchor key is held in a Coinbase CDP server wallet" as a fact of operation, never as a claim
    that Coinbase vouches for a record (rule 10).

## 7. Before go-live (the maintainer, then C13 checks)

1. In the CDP portal, confirm §1's four points on the current documentation: enclave custody, the
   wallet secret needed for signing, rotation without an address change, and `signEvmTransaction`
   rules on `evmAddress` and `ethValue`. Post one line on #4 per point. If one does not hold, this
   ADR is reopened before the first transaction.
2. Create a **new CDP project** for anchoring only, with 2FA by a security key (not SMS). Create one
   EVM account, the policy of §6, the API key and the wallet secret. Copy each secret into the
   password manager and Render without showing it on screen. Never paste one into a session, an
   issue or a chat.
3. Confirm whether that API key can manage policies.
   - If the portal can make an API key without that right, use such a key for the worker.
   - If not, say so on #4. §5's "both" row then reads "anything, the float included", and the
     float stays at runbook §3's floor plus a few days.
4. Staging first: a Base Sepolia account in a separate CDP project (or the local key), a week of
   anchors with no `signer_mismatch` or refusal, then production.
5. Fund the production account on **Base mainnet** with a small float only. Post on #4 only its
   address and "deploy done". C13 then checks the published list and the first anchor transaction.

## 8. Rejected

- **`sendEvmTransaction` (CDP sends and picks the nonce).** A second send path beside the database's
  nonce and attempt rules, and a CDP retry the worker cannot see would be an automatic resend of a
  mutating call (rule 5).
- **A CDP smart account with a paymaster.** A different `from` (the smart account), a user operation
  instead of a transaction, and the record's checks of ADR-023 §4.2 would change. That is not worth
  it for a few cents a day.
- **The same CDP project as x402 or the demo.** One wallet secret would then reach the anchor key.

## 9. Residual risks

- Coinbase's service is a dependency of anchoring. While it is down, Base anchors wait (`pending`),
  and nothing is lost.
- The policy does not see the record's bytes (§6).
- If CDP ends server wallets, or the account cannot be kept, the address must move (§6). Old
  anchors stay verifiable against the old entry and its window.
- §1 was read through a web search, not the pages themselves (§7 item 1).

## 10. Plan (rule 11)

| PR  | Owner | What                                                                                               |
| --- | ----- | -------------------------------------------------------------------------------------------------- |
| 1   | C13   | This ADR                                                                                           |
| 2   | C1    | Worker: the `cdp` signer behind the seam, the address check, the tests of §4 (core, gate C4)       |
| 3   | C2    | `render.yaml` variables, the runbook (CDP portal steps, policy, rotation), gate C4, checked by C13 |

Target: the 28/12 deploy. If PR 2 is not gated by 27/12 12:00 Warsaw, this is said on #4, and the
Base anchor starts with the next deploy, still on CDP (7991209223).
