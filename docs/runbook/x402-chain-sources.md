# Runbook: chain read sources and the staging wallet for x402 (ADR-019, ADR-019a)

For the maintainer. Do it **once per environment**, before the first x402 payment check runs there. Without two usable sources
the check ends `unknown` with reason `no_sources` and never `VERIFIED` (ADR-019 §2.6), so doing nothing is safe, only blind.

Rules for every step: a value is entered by hand in the Render dashboard, **Save only**, then _Deploy a specific commit_ (never
_Deploy latest commit_, never Blueprint Sync). A secret goes only into the Render environment or the password manager, never into
chat, a pull request, an issue, a log or a test fixture.

## 1. What is configured

Each chain read source is **one variable on the worker service only** (`levyrail-worker`), `sync: false`. The API, MCP and
migrate services do not get it (ADR-019 §2.6, rule 16).

| Variable                                   | Network        | Where             |
| ------------------------------------------ | -------------- | ----------------- |
| `LEVYRAIL_CHAIN_RPC_BASE_1`                | Base mainnet   | production worker |
| `LEVYRAIL_CHAIN_RPC_BASE_2`                | Base mainnet   | production worker |
| `LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1`, `_2`  | Base Sepolia   | staging worker    |
| `LEVYRAIL_CHAIN_RPC_SOLANA_1`, `_2`        | Solana mainnet | production worker |
| `LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1`, `_2` | Solana devnet  | staging worker    |

Value format: `<operator label>|<https URL>`, for example `exampleop-a|https://…`. The label is a short plain word for the
operator and is the only part that appears in logs and evidence. The URL is **a secret** even when it looks public, because some
providers put the key in the path. Only `https` is accepted; anything else makes that source unusable.

Optional tuning, no secret: `LEVYRAIL_CHAIN_RECHECKS_PER_MINUTE` (default about 8, ADR-019 §2.5).

## 2. Choose two independent operators per network

- The two sources of one network must be **two different operators**, with different labels and different hosts. The loader refuses
  a second source with the same label or the same host (`source_unusable`).
- Base's own public endpoint and the CDP endpoint are both one operator's, so they are **not** a valid pair.
- A rate-limited public endpoint is acceptable on a test network (staging) only. Production uses two keyed endpoints from two
  providers.
- Before choosing, read each provider's current terms and rate limits on its own site. This runbook does not quote a provider's
  price or limit, because those change.

## 3. Staging (Base Sepolia and Solana devnet), first

- [ ] **1.** Create the two Base Sepolia sources and the two Solana devnet sources with two different operators each.
- [ ] **2.** Render → `levyrail-worker` (staging) → Environment → add the four variables of the staging rows above. Save only, then
      deploy the commit named for the window.
- [ ] **3.** Check the worker started: `/ready` answers 200 with a small `heartbeat_age_ms`. A refused value shows as a log line
      that names the **label**, never the URL. If a URL appears in any log line, rotate that key at the provider at once and report
      it as a finding.
- [ ] **4.** Create the staging payer wallets (one for Base Sepolia, one for Solana devnet) in a wallet tool on the maintainer's
      own machine. **Keep the private key and the seed phrase only in the password manager.** Levyrail stores and needs the
      **public address only** (ADR-019a §5). Fund them with test tokens from the networks' public faucets. Test tokens have no
      value; never fund a staging wallet from a mainnet wallet.
- [ ] **5.** Hand the public addresses to the session that records the test vectors (C3 with C2, ADR-019a §5). The vectors are
      recorded from real test-network payments, stored with the source **label** only.

## 4. Production (Base mainnet and Solana mainnet), later

Production variables and mainnet go live in the production window after the freeze, not before. Same steps as §3 with the four
production rows, **plus**:

- [ ] Give the production worker mainnet sources only, and the staging worker test-network sources only.
- [ ] The check runs on a test payment of a small amount from a wallet the maintainer owns, and the receipt must read `VERIFIED`
      with both sources named by label in the evidence. A receipt that reads `UNKNOWN` with `no_sources` or `sources_disagree`
      means one source is down or the two disagree: do not enable the feature for customers until it reads `VERIFIED` twice.
- [ ] Levyrail holds no customer funds and moves no money in this feature. It only reads the chain.

## 5. Changing or revoking a source

- **A key may have leaked, or a provider changes:** create a new key at the provider, edit the one variable in Render, Save only,
  deploy the worker commit currently live, then revoke the old key at the provider. Between the two steps the other source still
  answers, so the check may end `unknown` for a short time but never `VERIFIED` on one source.
- **A provider is down for long:** change one source to a third operator the same way. Do not set both to one operator.
- **Remove a network:** delete both variables of that network and redeploy the worker; checks on it end `unknown` `no_sources`.

## 6. If something is wrong

- **Receipts stay `UNKNOWN` with `no_sources`:** fewer than two usable sources on that network. That result is terminal and has
  no re-check (ADR-019 §2.6), so a payment checked before the fix is not re-read on its own. Check the two variables exist on
  the worker (not the API), have the `label|URL` form, use `https`, and that the labels and hosts differ.
- **`sources_disagree`:** the two operators gave different answers (a block hash, finality, or the transfer). Re-read later; it is
  an `unknown`, not a failure. If it repeats for hours, replace one operator.
- **Never** copy a URL, key or seed phrase into a ticket. Report the label and the time only.
