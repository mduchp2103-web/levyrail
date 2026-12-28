# ADR-023a — The Base anchor key in a CDP server wallet

- Status: **Proposed**
- Date: 2026-12-23
- Ticket: anchoring on Base for the 28/12 deploy (levyrail-ops #4 7991209223, which replaces point 1
  of 7991080259) · hard rules 3, 5, 6, 10 and 16
- Amends ADR-023 §5.3 item 1 (where the Base transaction is signed) and §5.4 (keys, wallets, the
  worker's address check). Nothing else in ADR-023 changes, nor does ADR-035.
- Does not change: the record, the leaves, the tree, the receipt, `anchors[]`, the verifier
  libraries, the published addresses document, the nonce rules, the fee rules, the anchor tables or
  their reason codes (no migration), or Solana.
- Owners of what follows:
  - C13: this text;
  - C1: the worker's signer behind the existing seam (§4), with its tests;
  - C2: `render.yaml`, the runbook and the maintainer's steps in the CDP portal (§6, §7), checked by
    C13.
- Gates: an ADR is `core` (CLAUDE.md rule 14), so C4 is the gate of this ADR and of the worker and
  `render.yaml` PRs. C9 reads the text, per the coordinator's decision 7991209223.

## 1. Context

ADR-023 §5.4 keeps one secp256k1 key per chain as a worker secret (`LEVYRAIL_ANCHOR_KEY_BASE`),
and the worker signs each Base anchor transaction locally (§5.3 item 1). The maintainer wants the
Base anchor address to be a **CDP server wallet** account from its first transaction, so that one
address carries the whole history and, per CDP's documentation, the key is held inside Coinbase's
service rather than in Levyrail's environment.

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
  rules can test the destination address (`evmAddress`) and the value (`ethValue`). An operation
  that some rule names, and that no rule matches, is rejected (`no_rule_matched`); an operation
  that **no rule names is accepted by default** (`no_rule_for_operation`, §6, amended 28/12).

**Export: assumed possible.** CDP's v2 API has an export call for an EVM account's private key
(`POST /v2/evm/accounts/{address}/export`), and no policy operation that denies it was found
(levyrail-ops #4 8004575067 point 2 (g)). So whoever holds both credentials is assumed able to
export the key, and a leak of both is treated as a leak of the key itself (§5). If the portal can
turn export off for this project or account, §7 item 3 turns it off and this paragraph is amended.

## 2. Decision in one paragraph

The worker keeps building the Base transaction itself, with the nonce from the database and the
fee limits of ADR-023 §5.3, and asks CDP only for a **signature** of it (`signEvmTransaction`). It
never asks CDP to send. It takes only the signature from CDP's answer, rebuilds the signed bytes
from its own fields, checks them with the same guard the send path uses, records them exactly as
today, and broadcasts them through its own `_1` source. So rule 5 and the reconciliation of ADR-023
§5.3 items 2–4 are unchanged. The CDP account lives in a **CDP project used for anchoring only**,
and a policy on it accepts only a transaction to the account itself with value 0 and names every
other operation (§6). The address is
published as today. Verifiers never contact CDP and learn nothing new. The local key stays possible
by configuration, for staging, development, and a later move of address; there is **no automatic
fallback** from one signer to the other.

## 3. What CDP is asked to do

- **Sign only.** One call per try: `signEvmTransaction` on the anchor account, with the unsigned
  EIP-1559 (type 2) transaction the worker built:
  - `chainId` 8453 (Base) or 84532 (Base Sepolia);
  - `to` = the anchor address, `value` 0, an empty access list;
  - `data` the record of ADR-023 §5.1 (later with the ADR-035 suffix);
  - the nonce from the database, and the gas limit and fees of the current code.
- **What the worker takes from the answer (rule 6).** Only the signature: `yParity`, `r` and `s`.
  - The worker parses CDP's signed transaction and refuses it unless every field other than the
    signature equals the ones it asked for.
  - It normalizes `s` to the low half of the curve order (flipping `yParity`), which is the same
    signature by the same key.
  - It rebuilds the raw bytes from **its own** unsigned fields and that signature, and runs the send
    path's guard on them, `isBaseAnchorTransaction`
    (`packages/connectors-verified/src/chain/anchor-send-base.ts`). The guard checks type 2,
    canonical form, value 0, the anchor record as data, an empty access list, gas within
    `MAX_ANCHOR_GAS`, low `s`, and the recovered signer equal to the anchor address.
  - The worker computes the hash itself.
  - Only then are the attempt and the bytes recorded (ADR-023 §5.3 item 1). So nothing recorded can
    be refused later at send, leaving `sent_unknown` and Base blocked for 24 hours.
  - Any failure here is `signer_mismatch` (below).
- **Never `sendEvmTransaction`.** A send by CDP would be a second path that the database's nonce and
  attempt rules do not see, and CDP would pick the nonce. With sign only, the database stays the
  only place a nonce is allocated (ADR-023 §5.3 item 7).
- **A sign call that errors or times out** records nothing and sends nothing. The next try asks for
  a signature again with the **same nonce** and the **same record**, to the same address, with value
  0, on the same chain. The fees are read again on each try, under the same cap: a stale fee can sit
  under the base fee and hold the nonce.
  - Two signatures for one nonce can exist then. Only the one recorded is ever broadcast by
    Levyrail. CDP does not broadcast a signature it returns (to be confirmed, §7 item 1).
  - If an unrecorded one were broadcast by someone else, it would carry the same valid record, so
    it is benign as an anchor. Its nonce has no recorded hash, though, so the next attempt's check
    raises `nonce_consumed`, a key alert, and a person decides (ADR-023 §5.3 items 4 and 7).
  - No idempotency key is reused across tries: each try is a new sign request.
  - The job's lease is longer than the call's 8 s timeout, so a try never overlaps the next.
- **Refusals and mismatches add no state and no reason code.** A policy refusal (`no_rule_matched`,
  `policy_violation`) and a `signer_mismatch` both:
  - record nothing and send nothing;
  - log an alert line (`anchor_signer_refused` or `anchor_signer_mismatch`), never with a value;
  - end the job as an error that the anchor queue retries with ADR-019 §2.5's backoff (from 1
    minute, doubling, at most 1 hour).

  The batch stays `pending` on Base, with no event. Each retry is one more sign request for the same
  nonce and record (fees read again, as above). A person reads the alert and fixes the configuration. Nothing is ever sent
  while it repeats.

## 4. The worker (C1)

- **The seam is wider than `sign`.** Today `BaseAnchorConfig` requires a key, and the address is
  derived from it (`apps/worker/src/anchor-base.ts:111`, `checked()`). With CDP:
  - the configuration carries the address instead;
  - a signer object replaces the key, with two implementations, `local` (today's, from
    `LEVYRAIL_ANCHOR_KEY_BASE`) and `cdp`;
  - `sign(record, nonce)` keeps its contract, and the send, check and balance paths do not change.
- **Choosing the signer.** `LEVYRAIL_ANCHOR_SIGNER_BASE`:
  - unset or `local`: today's behavior, so an environment that has only the key keeps anchoring;
  - `cdp`: the CDP signer;
  - any other value, a missing variable the chosen signer needs, or `cdp` with
    `LEVYRAIL_ANCHOR_KEY_BASE` also set: Base anchoring is off with a note, as in ADR-023 §5.1.
- **The address check (amends ADR-023 §5.4 point 2).** `anchorSetup` stays synchronous, reads only
  the environment and never throws (`apps/worker/src/anchor-config.ts`).
  - With `cdp`: Base anchoring is on only when `LEVYRAIL_ANCHOR_CDP_ADDRESS` equals the open entry
    of `LEVYRAIL_ANCHOR_ADDRESSES` for the chain. The real proof is per signature: the recovered
    signer of every signed transaction must be that address (§3).
  - CDP is not read at start-up. A CDP that is down at boot shows only as the first sign request
    failing, with the retry of §3.
  - With `local`: the address is derived from the key, as today.
  - Either way, a mismatch turns Base off, and the note names the chain only.
- **Variables** (worker only, `sync: false` for the secrets, never logged, never in a row or an
  event, as ADR-019 §2.6):
  - `LEVYRAIL_ANCHOR_SIGNER_BASE`;
  - `LEVYRAIL_ANCHOR_CDP_API_KEY_ID`;
  - `LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET`;
  - `LEVYRAIL_ANCHOR_CDP_WALLET_SECRET`;
  - `LEVYRAIL_ANCHOR_CDP_ADDRESS` (public; equal to the open entry).
- **The call.** Through `bounded-http`, with an 8 s timeout (well inside the worker's 15 s stop wait; amended 25/12, levyrail-ops #4 8052516194), no redirect, a capped body, and one
  origin (CDP's API host, added to the worker's allowed hosts). The CDP SDK may be used only if it can be
  held to those limits: its exact version pinned, any usage or error reporting it sends to its vendor
  turned off, and a test that the only outbound host during a sign is CDP's API origin. Otherwise
  the worker calls the REST endpoint directly. That is C1's choice, gated by C4.
- **Unchanged:**
  - the balance floor and the fee cap, read from Levyrail's own sources, never from CDP;
  - the one-live-attempt rule and the nonce allocation;
  - rule 7's fee record;
  - the send path's guard.
- **Tests** (written first, red before green, with a fake CDP and two batches on two days):
  - CDP down, and CDP slow past the timeout: nothing recorded, nothing sent, a retry, the same
    nonce on the next try;
  - CDP unreachable at start-up: the worker starts and Base waits for the first sign;
  - CDP refuses by policy: an alert, no attempt, no event, a retry;
  - CDP returns a transaction with another nonce, value, `to`, `data`, chain id (mainnet against
    Sepolia), gas limit or fee, a non-type-2 transaction, a non-empty access list, trailing bytes,
    or a signature by another address: `signer_mismatch`, nothing recorded;
  - CDP returns a high-`s` signature: normalized, recorded once, and the recorded bytes pass
    `isBaseAnchorTransaction`;
  - the worker stops between CDP's answer and the record: nothing recorded, and the next try signs
    again;
  - a sign that timed out and then succeeds: one attempt recorded, one broadcast;
  - **never two sends for one day:** a second job for the same batch while one attempt is live is
    refused by the database (ADR-023 §5.3 item 7) with the CDP signer too;
  - the signer variable unset (`local`), unknown, or `cdp` with a key also set; and the configured
    address different from the published open entry: Base off, or on, as above;
  - no CDP credential or URL appears in any log line, row, event or `/ready` note.

## 5. Leaks, and what each one allows

The harm of any leak is bounded as in ADR-023 §5.4:

- the receipt's Ed25519 signature is separate, so no anchor can make a forged receipt pass;
- the wallet holds a small float only (runbook §3).

| What leaks                                      | What it allows                                                                                                                                                                                                                                                                                      | Response                                                                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| The API key alone                               | No signature, since signing needs the wallet secret. Reading the project's accounts. If that key may manage policies (§7 item 3), changing the policy, which matters together with the wallet secret                                                                                                | Delete the key in the portal and make a new one. Check that the policy is unchanged and `active`, and that no account policy is attached |
| The wallet secret alone                         | Nothing without an API key of the project                                                                                                                                                                                                                                                           | Rotate the wallet secret in the portal                                                                                                   |
| Both                                            | If the key cannot be exported, the EIP-7702 delegation call is not available and the API key cannot change policies: signing within the policy, that is records from Levyrail's address and the float spent on gas, not a transfer out. Otherwise, assume the key itself is out, the float included | Both of the above, and **move to a new address** (runbook §6.2): rotating credentials does not undo a leaked key                         |
| The worker's environment (a compromised worker) | Both credentials at once: the row above                                                                                                                                                                                                                                                             | As above (runbook §5.2)                                                                                                                  |
| The CDP portal login (the organization)         | New API keys, policy edits, possibly other projects                                                                                                                                                                                                                                                 | Recover the login, revoke every key, check every policy, and move to a new address                                                       |
| Coinbase's service itself                       | Signing anything with the account. This is the custody trade-off of using a provider                                                                                                                                                                                                                | Move to a new address (runbook §6.2), on CDP or a local key                                                                              |

- **Detection is unchanged.** A transaction from the anchor address that Levyrail did not record
  uses a nonce, so the next attempt's nonce check raises `nonce_consumed` and stops Base sends until
  a person clears it (ADR-023 §5.3 items 4 and 7).
- **One project, anchoring only.** The wallet secret covers every account of its project. So the
  anchor account must be in a CDP project that holds no other account: no x402, demo, AgentKit or
  test wallet. A leaked credential of another project then never reaches the anchor key, and the
  reverse holds too. A compromised portal login can still cross projects (row above).

## 6. Policy, rotation and publication

- **The policy** (C2's runbook gives the portal steps; C13 checks them). **Amended 28/12/2026
  (CDP-1):** CDP does not deny by default. An operation that no rule names is **accepted**
  (`no_rule_for_operation`); only an operation that some rule names, and that no rule matches, is
  refused (`no_rule_matched`). That is CDP's own text in its API description
  (`@coinbase/cdp-sdk` 1.65.0, `coinbaseDeveloperPlatformAPIs.schemas.ts:9573-9574`). So every
  operation a rule can name is named, in **one project policy** that holds every rule, the accept
  included: CDP evaluates the project policy first and stops at the policy whose rule matches, so
  an accept and its rejects are never split across two policies.

  | Action | Operation              | Criteria                                                    |
  | ------ | ---------------------- | ----------------------------------------------------------- |
  | reject | `signEvmTransaction`   | `evmAddress` not in `[anchor address]`                      |
  | reject | `signEvmTransaction`   | `ethValue` `>` `0`                                          |
  | accept | `signEvmTransaction`   | `evmAddress` in `[anchor address]`, and `ethValue` `<=` `0` |
  | reject | `sendEvmTransaction`   | `ethValue` `>=` `0`                                         |
  | reject | `signEvmHash`          | none (this rule takes no criteria)                          |
  | reject | `signEvmMessage`       | `evmMessage` matches `(?s).*`                               |
  | reject | `signEvmTypedData`     | `evmTypedDataVerifyingContract` not in `[anchor address]`   |
  | reject | `prepareUserOperation` | `ethValue` `>=` `0`                                         |
  | reject | `sendUserOperation`    | `ethValue` `>=` `0`                                         |
  - **No account policy is attached to the anchor account,** and the project policy's status is
    `active`. CDP evaluates the project policy, then the account policy, and stops at the policy
    whose rule matches; a `paused` policy is skipped as if it were not attached. So an accept in an
    account policy could accept what the project policy only failed to match, and a paused project
    policy accepts everything. The two `signEvmTransaction` rejects make the project policy refuse
    another address or any value itself (rejects are evaluated before accepts), whatever comes
    after it.
  - **`transfer` is not in the table.** Its rules govern custodial transfers and are accepted only in
    policies of `groupType: "entity"`, not in this project policy; the anchor account is not a
    custodial one. The simulation offers no transfer input, so it cannot be checked here either.
  - A `signEvmTransaction` that is not to the anchor address, or carries value, is refused because
    a reject matches. Typed data with no verifying contract, or with the anchor address as one, is
    refused either way: the operation is named and no rule of this policy accepts it.
  - **No network criterion exists for `signEvmTransaction`** (its criteria are `ethValue`,
    `evmAddress`, `evmData` and `netUSDChange` only). The worker's guard fixes the chain id
    (§4), so the chain is bound there, not by CDP.
  - **Three calls no rule can name:** key export (by address, and by account name) and the EIP-7702
    delegation call. None is an operation of any rule, so the policy does not refuse them. The
    delegation call signs an authorization and **submits a type 4 transaction from the anchor
    address**, so with both credentials more than self-transactions of value 0 is possible. §1 and
    §5 already treat a leak of both credentials as a leak of the key; §7 item 3 turns export off if
    the portal can.
  - **The check that settles it, before any funding** (§7 item 1): CDP's policy simulation, which
    signs and sends nothing. For the anchor account: `signEvmTransaction` to itself with value 0 is
    `rule_accepted`; the same with value 1, and to another address, is `rule_rejected`; each of the
    six other EVM server-account operations of the table (`sendEvmTransaction`, hash, message,
    typed data, both user operations) is refused. A user operation needs a smart account, which
    the anchor account is not; an error that names the missing smart account counts as refused,
    since the account cannot make one without the delegation call (above). Solana and end-user
    operations are not asked: they do not apply to this account. **An answer
    `no_rule_for_operation` for any of those seven operations means the policy is incomplete: the
    wallet is not funded.** That no account policy is attached is read from the account itself:
    its `policies` list holds the project policy's id only (an answer of the simulation stops at the
    policy whose rule matched, so it cannot show this).

  A policy cannot read the record's bytes: CDP's data rules apply to function calls, and the record
  is not one. So "only our anchor data" is enforced by the worker's guard and by the verifiers, not
  by CDP. The policy limits signing to self-transactions of value 0; with both credentials, the
  delegation call and export are outside any policy (above, and §5).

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
    that Coinbase vouches for a record (rule 10), and never as a partnership with Coinbase
    (`docs/integrations/listings.md` §5).

## 7. Before go-live (the maintainer, then C13 checks)

1. In the CDP portal, confirm on the current documentation, one line on #4 per point:
   - the enclave custody;
   - that signing needs the wallet secret;
   - that rotation does not change the address;
   - the `signEvmTransaction` rules on `evmAddress` and `ethValue`;
   - that `signEvmTransaction` only signs and never submits the transaction, in the API and in the
     SDK if one is used (§3);
   - ~~**default deny**~~ settled by CDP's own text (28/12, CDP-1): it does **not** hold, so §6
     names every operation; the simulation of §6 replaces this point, and its answers go on #4;
   - **export**: whether this account's key can be exported, and whether a policy or a portal
     setting can deny it (assumed possible, §1).

   The answers from CDP's documentation are on #4 (8004575067); the maintainer confirms in the
   portal what only the portal shows. If custody or sign-only does not hold, or the simulation of
   §6 answers `no_rule_for_operation` for any operation, this ADR is reopened before the first
   transaction. Default deny was found not to hold (28/12); §6 was amended for it. Export being possible does not reopen it: §5 already
   treats a leak of both credentials as a leak of the key.

2. Create a **new CDP project** for anchoring only, with 2FA by a security key (not SMS). Create one
   EVM account, the policy of §6, the API key and the wallet secret. Copy each secret into the
   password manager and Render without showing it on screen. Never paste one into a session, an
   issue or a chat.
3. Confirm whether that API key can manage policies, and whether export can be turned off.
   - If the portal can make an API key without that right, use such a key for the worker.
   - If the portal can turn export off for the project or the account, turn it off and say so on
     #4.
   - Otherwise say so on #4. §5's "both" row then reads "assume the key is out", and the float stays
     at runbook §3's floor plus a few days.
4. **No staging rehearsal** (the maintainer, levyrail-ops #4 8005573978): there is one live
   environment, and a refusal or a bad parse sends nothing (§3, §4), so the risk of going straight
   to mainnet is a missing anchor, not a wrong one. The **first mainnet transaction is the test**:
   the float at runbook §3's floor, and C13 checks it on chain and with both verifier libraries
   within the hour. Any `anchor_signer_*` line in the worker log means: unset
   `LEVYRAIL_ANCHOR_CHAINS` on the worker and deploy (runbook §4). The wallet is made on 4–5
   January, not with the 28/12 deploy.
5. Fund the production account on **Base mainnet** with a small float only. Post on #4 only its
   address and "deploy done". C13 then checks the published list and the first anchor transaction.

## 8. Rejected

- **`sendEvmTransaction` (CDP sends and picks the nonce).** A second send path beside the database's
  nonce and attempt rules, and a CDP retry the worker cannot see would be an automatic resend of a
  mutating call (rule 5).
- **Recording CDP's signed bytes as returned.** They could pass a field check and still fail the
  send path's guard, leaving an attempt that can never be sent (§3).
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

| PR  | Owner | What                                                                                                                                                                   |
| --- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | C13   | This ADR (gate C4; C9 for the text)                                                                                                                                    |
| 2   | C1    | Worker: the signer seam, the `cdp` signer, the address check, the tests of §4 (core, gate C4)                                                                          |
| 3   | C2    | `render.yaml` variables and the runbook (CDP portal steps, policy, rotation); gate C4, checked by C13. It merges after PR 2, and sets `cdp` only once PR 2 is deployed |

Target: the 28/12 deploy. If PR 2 is not gated by 27/12 12:00 Warsaw, this is said on #4, and the
Base anchor starts with the next deploy, still on CDP (7991209223).
