# Runbook: the Base anchor key in a Coinbase CDP server wallet

Decision: ADR-023a (the signer seam, the `cdp` signer, leaks and what each allows). Worker code: C1
(#1883, #1888). Variables: `render.yaml`, on the worker only. Owner of this runbook: C2; C13 checks
the policy steps. It extends `anchor-wallets.md` (addresses, floats, the published list); it does not
replace it. **The portal's button names are not repeated from memory here: CDP's own documentation is
the authority for where a setting is, and ADR-023a §7 item 1 is the list of facts the maintainer
confirms there before the first transaction.** Never paste a secret into a session, an issue, a chat
or a screenshot; each one goes from the portal to the password manager and to Render, and nowhere else.

## 1. The five variables (worker only, typed by hand in Render, never in `render.yaml`)

| Variable                             | Secret | What it is                                                                 |
| ------------------------------------ | ------ | -------------------------------------------------------------------------- |
| `LEVYRAIL_ANCHOR_SIGNER_BASE`        | no     | `cdp` for this signer. Unset or `local`: the plain key, as today           |
| `LEVYRAIL_ANCHOR_CDP_API_KEY_ID`     | no     | The id of the CDP API key (it is an identifier, still typed by hand)       |
| `LEVYRAIL_ANCHOR_CDP_API_KEY_SECRET` | yes    | The CDP API key's secret                                                   |
| `LEVYRAIL_ANCHOR_CDP_WALLET_SECRET`  | yes    | The wallet secret that CDP requires to sign                                |
| `LEVYRAIL_ANCHOR_CDP_ADDRESS`        | no     | The public address of the CDP account; must equal the open published entry |

`cdp` together with `LEVYRAIL_ANCHOR_KEY_BASE` set turns Base anchoring **off** with a note (ADR-023a
§4): when you move to CDP, remove the plain key from Render in the same step. A missing value turns it
off too, never a crash. `LEVYRAIL_ANCHOR_CHAINS`, the floor and the fee cap stay as in
`anchor-wallets.md`.

## 2. Before the first transaction (ADR-023a §7; the maintainer, then C13)

1. In the CDP documentation and portal, confirm and write **one line on #4 per point**: the enclave
   custody; that signing needs the wallet secret; that rotation does not change the address; the
   `signEvmTransaction` rules on `evmAddress` and `ethValue`; that `signEvmTransaction` only signs and
   never submits; **default deny** (an operation with no `accept` rule is refused, and whether an
   account policy or a project policy is evaluated first); **export** (this account's key cannot be
   exported, or its policy denies export). If one does not hold, the ADR is reopened.
2. Create a **new CDP project for anchoring only**, with two-factor sign-in by a **security key** (not
   SMS). Create one EVM account in it. Put each secret in the password manager as you create it.
3. **The policy** (ADR-023a §6), attached to that account (or the project, which holds only it):
   - one `accept` rule for `signEvmTransaction`: `evmAddress` (the destination) in `[the anchor
address]` and `ethValue` `<=` `0`;
   - a network restriction to Base (Base Sepolia on staging), where the portal offers one for signing;
   - **no rule for any other operation**: `sendEvmTransaction`, hash, message and typed-data signing,
     user operations, EIP-7702 authorizations, export and any transfer must all be refused.
4. Create the API key. **Say on #4 whether the portal can make one without the right to manage
   policies.** If it can, use that one. If not, say so: the "both" row of ADR-023a §5 then reads "assume
   the key is out", and the float stays at the floor of `anchor-wallets.md` §3 plus a few days.
5. **Staging first:** a Base Sepolia account in a separate CDP project (or the plain key), a week of
   anchors with no `signer_mismatch` and no refusal, then production.
6. **Production:** set the five variables on `levyrail-worker` (Environment, _Save only_), remove
   `LEVYRAIL_ANCHOR_KEY_BASE`, then _Deploy a specific commit `<SHA>`_ (the release commit). Fund the
   account on **Base mainnet** with a small float only. Post on #4 only the **address** and "deploy done".
   `LEVYRAIL_ANCHOR_ADDRESSES` gets the CDP address as one open entry for the chain, with `from` = the
   first anchor's time (`anchor-wallets.md` §6). C13 then checks the published list and the first
   anchor transaction.

## 3. Rotation (ADR-023a §6)

- **Wallet secret and API key:** rotate in the portal; the address does not change. Update the two
  variables in Render, then _Deploy a specific commit `<SHA>`_ on the worker. Check on the next anchor
  that no `signer_mismatch` appears.
- **The address** does not rotate. Leaving it is the move of `anchor-wallets.md` §6.2: a new address
  (another CDP account in a new project, or a plain key) with a `from` date, and the old entry closed
  with `until`. Entries are never removed.

## 4. What the alerts mean (worker log lines, never with a value)

- `anchor_signer_refused`: CDP's policy or API refused to sign. Read the policy and the account's
  state in the portal. Nothing was sent. Do not widen the policy to make it pass; tell C1 and C13.
- `anchor_signer_mismatch`: CDP returned a signature by an address that is not the configured one.
  **Stop:** suspend the worker's anchoring (unset `LEVYRAIL_ANCHOR_CHAINS`, deploy) and tell C13. Nothing
  was recorded.
- The anchor account's balance under the floor: top it up as in `anchor-wallets.md` §3.

## 5. What a leak allows (summary of ADR-023a §5)

A leaked API key without the wallet secret cannot sign. A leaked wallet secret without the API key
cannot sign. Both together can sign only what the policy accepts: a self-transaction of value 0 to the
anchor address, which costs gas from the float and nothing else. On a suspected leak: rotate both in
the portal, deploy the worker, and tell C13.
