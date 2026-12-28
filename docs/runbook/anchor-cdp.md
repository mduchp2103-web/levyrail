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

The step-by-step guide for creating the account (project, sign-in, wallet secret, two keys, account,
policy, simulation) is kept on the private ops tracker and follows this section. What it rests on, from
CDP's own pages (read 28/12/2026):

1. **Facts that hold** (CDP, "Policy Engine" and "Test and Debug Policies"): an operation that no rule
   names is **accepted** (`no_rule_for_operation`), and one that a rule names but none matches is
   rejected (`no_rule_matched`). So "one accept rule and nothing else" is **not** default deny; the policy
   of point 3 names every EVM operation of an API-key account (the amended ADR-023a §6 says the same).
   Export exists for API-key accounts, needs the key's **Export** scope and cannot be named in a rule;
   neither can the EIP-7702 delegation call. Both stay outside any policy and are the residual risk of
   the "both credentials" row in §5.
2. Create a **new CDP project for anchoring only**, with a second sign-in factor by a **security key** (not
   SMS). Generate the **wallet secret** once (the portal shows it once) and create one EVM account in it
   (`cdp evm accounts create name=levyrail-anchor`). Put each secret in the password manager as you create
   it.
3. **The policy** (ADR-023a §6, as amended 28/12 after CDP's own text showed that it does not deny by default): one **project** policy, created in the
   portal (Non-custodial Wallet, Security, Create project policy), holding every rule, the accept
   included (CDP stops at the first policy that has a matching rule, so an accept and its rejects are never
   split). **No account policy is attached** to the anchor account, and the project policy's status is
   `active` (a paused policy is skipped). Within a policy rejects are evaluated before accepts:

   | Action | Operation              | Criteria                                                      |
   | ------ | ---------------------- | ------------------------------------------------------------- |
   | reject | `signEvmTransaction`   | `evmAddress` not in `[the anchor address]`                    |
   | reject | `signEvmTransaction`   | `ethValue` `>` `0`                                            |
   | accept | `signEvmTransaction`   | `evmAddress` in `[the anchor address]`, `ethValue` `<=` `0`   |
   | reject | `sendEvmTransaction`   | `ethValue` `>=` `0`                                           |
   | reject | `signEvmHash`          | none (the rule takes none)                                    |
   | reject | `signEvmMessage`       | `evmMessage` matches `(?s).*`                                 |
   | reject | `signEvmTypedData`     | `evmTypedDataVerifyingContract` not in `[the anchor address]` |
   | reject | `prepareUserOperation` | `ethValue` `>=` `0`                                           |
   | reject | `sendUserOperation`    | `ethValue` `>=` `0`                                           |

   There is **no network criterion for `signEvmTransaction`** (only value, address, data and USD change;
   `evmNetwork` exists for `sendEvmTransaction` only): the chain id is fixed by the worker's own guard.
   `transfer` is not in the table (it governs custodial transfers). The policy `description` may hold only
   letters, digits, spaces, commas and dots, 50 at most.

4. **Check against CDP's simulation before funding** (it signs and sends nothing; `POST
/policy-engine/simulate`). Expected for the anchor account: `signEvmTransaction` to the anchor
   address with value 0 is `accept` (`rule_accepted`); the same with value 1, and to another address, is
   `reject` (`rule_rejected`); `sendEvmTransaction`, a hash and a message are `reject` (`rule_rejected`);
   typed data with the anchor as verifying contract is `reject` (`no_rule_matched`). The simulation stops
   at the policy whose rule matched, so it cannot show an account policy: read the account too
   (`cdp evm accounts get <address>`): its `policies` list must hold only the id of the project policy.
   **An answer `no_rule_for_operation` anywhere means that the policy is
   incomplete: do not fund.** The two user-operation rules need a smart account and are not simulated.
5. **Two API keys.** A setup key (with **Manage (modify policies)**, without **Export**) is used to create
   the account and the policy and to simulate, then deleted. The key that Render gets, `anchor-runtime`,
   is made with **Manage and Export off** and no IP allowlist (Render's outgoing addresses are not
   fixed). Whether wallet secret plus a key without Export really cannot export is not tested: ADR-023a
   §5 stays "assume the key is out".
6. **Production**, in this order, so Base is never half on:
   1. In Render, `LEVYRAIL_ANCHOR_ADDRESSES` is **the same value on `levyrail-api` and `levyrail-worker`**
      (`anchor-wallets.md` §6). Add the CDP address as one open entry for `eip155:8453`, with a `from`
      **not later than the worker's start**, and close (`until`) any older open entry for that chain:
      with two open entries the whole list is refused, and Solana stops too. Deploy the API first.
   2. On `levyrail-worker` (Environment, _Save only_), set the five variables of §1 and **remove
      `LEVYRAIL_ANCHOR_KEY_BASE`**. Then _Deploy a specific commit `<SHA>`_ (the release commit).
      Until the address is in the list, Base stays off with the note `address_not_published`.
   3. Fund the account on **Base mainnet** with a small float only (the floor of `anchor-wallets.md` §4).
      Post on levyrail-ops #5 only the **address** and "deploy done". There is no staging rehearsal for
      this account (ADR-023a §7 item 4; the staging week of `anchor-wallets.md` is about measuring
      cost): the first mainnet transaction is the test. C13 checks it on chain and with both verifier
      libraries within the hour. **Any `anchor_signer_*` line in the worker log during that hour:** unset
      `LEVYRAIL_ANCHOR_CHAINS` on the worker and deploy (§4), then tell C13.

## 3. Rotation (ADR-023a §6)

- **Wallet secret and API key:** rotate in the portal; the address does not change. A new API key is made
  as in §2 point 5 (Manage and Export off); a default key is wider. Update the two
  variables in Render, then _Deploy a specific commit `<SHA>`_ on the worker. Check on the next anchor
  that neither `anchor_signer_unavailable` (a 401 from a wrong or stale credential) nor `anchor_signer_mismatch` appears.
- **The address** does not rotate. Leaving it is the move of `anchor-wallets.md` §6.2: a new address
  (another CDP account in a new project, or a plain key) with a `from` date, and the old entry closed
  with `until`. Entries are never removed.

## 4. What the alerts mean (worker log lines, never with a value)

- `anchor_signer_refused`: CDP's **policy** refused to sign. Read the policy and the account's state in
  the portal. Nothing was sent. Do not widen the policy to make it pass; tell C1 and C13.
- `anchor_signer_unavailable`: CDP could not be reached or did not answer in time (a 401, 429, a 5xx or a
  timeout). Nothing was sent. If it lasts, check the API key in the portal (deleted or rotated?) and CDP's
  status; the worker retries on its own and never sends twice for one batch.
- `anchor_signer_mismatch`: CDP's answer was not a signature of exactly the transaction asked for, by the
  configured address (another signer, changed fields, a form that is not the expected one, or extra bytes).
  **Stop Base anchoring:** unset `LEVYRAIL_ANCHOR_CHAINS` on the worker (this also stops Solana) and
  _Deploy a specific commit `<SHA>`_, and tell C13. Nothing was recorded.
- `anchor_wallet_low`: top up as in `anchor-wallets.md` §4.

## 5. What a leak allows, and the response (ADR-023a §5; the ADR is the authority)

| What leaks                | Response                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| The API key alone         | Delete the key in the portal and make a new one; check that the policy is unchanged                                                 |
| The wallet secret alone   | Rotate the wallet secret in the portal                                                                                              |
| Both                      | Both of the above, **and move to a new address** (§3 and `anchor-wallets.md` §6.2): rotating credentials does not undo a leaked key |
| The worker's environment  | Both credentials at once: the row above                                                                                             |
| The CDP portal login      | Recover the login, revoke every key, check every policy, **and move to a new address**                                              |
| Coinbase's service itself | **Move to a new address** (`anchor-wallets.md` §6.2), on CDP or a plain key                                                         |

Whether the "both" case is bounded to gas (the key cannot be exported, the API key cannot change
policies) is what §2 point 5 sets up and does not prove: **assume the key itself is out** (ADR-023a §5). A transaction from the anchor address that Levyrail did not record raises
`nonce_consumed` at the next attempt and stops Base sends until a person clears it (`anchor-wallets.md` §5). Tell C13 on any suspected
leak.
