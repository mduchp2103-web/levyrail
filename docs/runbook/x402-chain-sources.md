# Runbook: chain read sources and the staging wallet for x402 (ADR-019, ADR-019a)

For the maintainer. Do it **once per environment**, before the first x402 payment check runs there. Without two usable sources
the check ends `unknown` with reason `no_sources` and never `VERIFIED` (ADR-019 §2.6), so doing nothing is safe, only blind.

**Status of the code:** the chain readers and `loadChainSources` are on `main` (the worker's anchoring uses them), but the x402 payment check is not wired into the API and the worker yet (ADR-019 §6, ADR-019a §7). Until it ships, the x402 check ignores these variables, so §3 steps 1, 2, 4 and 5 can be done now, while the log check of §3 step 3, the checks of §4, §5 and §7 apply only after
the release that ships them.

**Plan of 15/12 (coordinator):** reading the chain is read-only, so the **staging worker also reads
mainnet** (Base and Solana) as soon as the code that reads them is on `main` (target: 18/12), with a small test agent wallet.
§3 stays as the first step (test networks). §4 is the new mainnet read on staging, with the exact wallet and funding steps.
The old "production later" part is §5. Production mainnet still goes live only in the production window (23–28/12).

Rules for every step: a value is entered by hand in the Render dashboard, **Save only**, then _Deploy a specific commit_ (never
_Deploy latest commit_, never Blueprint Sync). A secret goes only into the Render environment or the password manager, never into
chat, a pull request, an issue, a log or a test fixture.

## 1. What is configured

Each chain read source is **one variable on the worker service only** (`levyrail-worker`), entered by hand in the dashboard.
`render.yaml` declares them on the worker as `sync: false` (no value in the file); enter each value by hand. The API, MCP and migrate services do not get
them (ADR-019 §2.6, rule 16).

| Variable                                   | Network        | Where                                                   |
| ------------------------------------------ | -------------- | ------------------------------------------------------- |
| `LEVYRAIL_CHAIN_RPC_BASE_1`, `_2`          | Base mainnet   | production worker; staging worker (read-only tests, §4) |
| `LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1`, `_2`  | Base Sepolia   | staging worker                                          |
| `LEVYRAIL_CHAIN_RPC_SOLANA_1`, `_2`        | Solana mainnet | production worker; staging worker (read-only tests, §4) |
| `LEVYRAIL_CHAIN_RPC_SOLANA_DEVNET_1`, `_2` | Solana devnet  | staging worker                                          |

Value format: `<operator label>|<https URL>`, for example `exampleop-a|https://…`. The label is a short plain word for the
operator and is the only part that appears in logs and evidence. The URL is **a secret** even when it looks public, because some
providers put the key in the path. Only `https` is accepted; anything else makes that source unusable.

Optional tuning, no secret, worker only: `LEVYRAIL_CHAIN_RECHECKS_PER_MINUTE` (default about 8, ADR-019 §2.5).

## 2. Choose two independent operators per network

- The two sources of one network must be **two different operators**, with different labels and different hosts. The loader refuses
  a second source with the same label or the same host (`source_unusable`).
- Base's own public endpoint and the CDP endpoint are both one operator's, so they are **not** a valid pair.
- A rate-limited public endpoint is acceptable on staging only (the test networks of §3 and the mainnet read of §4). Production uses two keyed endpoints from two
  providers.
- Before choosing, read each provider's current terms and rate limits on its own site. This runbook does not quote a provider's
  price or limit, because those change.

## 3. Staging (Base Sepolia and Solana devnet), first

- [ ] **1.** Create the two Base Sepolia sources and the two Solana devnet sources with two different operators each.
- [ ] **2.** Render → `levyrail-worker` (staging) → Environment → add the four variables of the staging rows above. Save only, then
      deploy the commit named for the window.
- [ ] **3.** Check the worker started: the API's `/ready` of that environment answers 200 with a small `heartbeat_age_ms`. A refused value shows as a log line
      that names the **label**, never the URL. If a URL appears in any log line, rotate that key at the provider at once and report
      it as a finding.
- [ ] **4.** Create the staging payer wallets (one for Base Sepolia, one for Solana devnet) in a wallet tool on the maintainer's
      own machine. **Keep the private key and the seed phrase only in the password manager.** Levyrail stores and needs the
      **public address only** (ADR-019a §5). Fund them with test-network gas tokens and test USDC from public faucets. Test tokens
      have no value; never fund a test-network wallet from a mainnet wallet (the mainnet test wallet of §4 is a different one).
- [ ] **5.** Hand the public addresses to the session that records the test vectors (C3 with C2, ADR-019a §5 and §7). The vectors are
      recorded from real test-network payments, stored with the source **label** only.

## 4. Staging reads mainnet (Base and Solana), with a small test agent wallet

Why: verification only reads the chain, so staging can verify **real mainnet payments** before production exists. The real
networks give the cases a test network cannot: real finality, real reorg risk, real operator disagreement. Target: staging
verifies real Base and Solana mainnet payments from **18/12**; 18–22/12 are test days (success, wrong amount, wrong payee,
late or expired, two operators disagreeing, finality). Production is unchanged and goes live only in its own window (§5).

**Order matters:** nothing here works until the code that reads mainnet is on `main` and the staging worker runs a commit that
has it. Do steps 1–7 first (they only prepare), then step 8 and the checks once the commit with the chain code is announced.

> **Not read by any code yet (audit A4-4, 26/12):** the chain readers are on `main` as a library, but the API and the worker do not plan or run the x402 check yet, so `LEVYRAIL_X402_MAINNET` changes nothing today, `on` included. Everything below describes what it does once that code ships; do not turn it on before the coordinator says the API and worker code that reads it is on staging.
>
> **The mainnet switch (ADR-019a §3a.7):** `LEVYRAIL_X402_MAINNET`, `off` or `on`, default `off`, the same value on `levyrail-api` and
> `levyrail-worker`. `render.yaml` declares it as `off` on both. While it is `off`, a Base mainnet payment works as today (the agent
> reports it, it is never checked on chain), a Solana mainnet proposal is refused (`422`), and no mainnet read is made; the RPC variables
> alone decide nothing. A Blueprint Sync would reset the value to `off` on both services without notice (the safe direction; a check planned while the two
> deploys roll out may end `network_disabled`), so check the dashboard after any Blueprint operation and, if it was on, turn it on again in the order of step 8. Turn it **on** only
> after steps 1–7 below and only once the chain code is on `main` and running on staging (step 8).
>
> **Low limits while mainnet is new (ADR-019a §3a.7, C1's migration):** a ceiling per payment and per wallet key per day applies on
> mainnet whatever limit is set in the dashboard, once that migration is on staging (1 USDC per payment and 5 USDC per wallet key per day to start with, the lower of it and the org's own limit); it
> applies to payments made through Levyrail. The real cap on what can be lost is the small balance of the test wallet (step 3). The test payments are a few
> cents each, far below the ceiling.

### What the maintainer does ("needs maintainer action")

- [ ] **1. Two mainnet read sources per network on the staging worker**, same rules as §2 (two different operators, `label|https URL`,
      the URL is a secret). Variables: `LEVYRAIL_CHAIN_RPC_BASE_1`, `_2` and `LEVYRAIL_CHAIN_RPC_SOLANA_1`, `_2` on
      **`levyrail-worker` (staging) only**, next to the test-network variables of §3. Staging may use rate-limited public
      endpoints (ADR-019 §2.6, ADR-019a §3.5), but as always the two sources of a network must be **different** operators (the loader
      refuses the same label or host); Base's own public endpoint and CDP count as one operator. Render → `levyrail-worker` (staging) → Environment → add, **Save only**, then
      _Deploy a specific commit_.
- [ ] **2. Two new wallets, used for nothing else** (one on Base, one on Solana), created in a wallet tool on the maintainer's own
      machine. Not an exchange account, not an existing wallet, not one that ever held anything of value. **The private key and the
      seed phrase go only into the password manager** (and, if the test agent runs as a service, only into that service's own Render
      Environment, never into the API, worker, MCP or migrate services, never into chat, a pull request or a log). Levyrail
      stores and needs the **public address only**.
- [ ] **3. Fund them with a small, fixed amount**, from the maintainer's own wallet or exchange, once, on the right network:
  - Base: USDC (native USDC on Base) for the test payments. Suggested ceiling: the equivalent of **US$10** in total, enough
    for several dozen payments of a few cents. The maintainer decides the figure; it must stay an amount that can be lost.
    Also a **very small amount of ETH on Base**: an x402 payment on Base is paid for by the facilitator, so the wallet needs
    none for that, but the final return transfer of the leftovers (below) is an ordinary transfer and needs ETH for its fee.
  - Solana: the same ceiling in USDC, plus a **little SOL** for network fees and for the one-time creation of the USDC token
    account. Keep only enough for a few fees and that account; ask in the coordination thread if unsure.
  - Check the **network and token** before sending: Base mainnet is chain `eip155:8453`; Solana mainnet is the genesis
    `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (ADR-019a §3.1). Take the USDC contract or mint address from the issuer's own page, never
    from a message, and compare it with the asset Levyrail's approval shows. A transfer on the wrong network is lost.
  - Send to the test wallet **once**, as a normal transfer. Never import the test wallet's key into the wallet you sent from,
    never give the test agent any other key, and never sign an "approve" or "allow spending" request from your main wallet
    for this test. Never top up a third time without writing the reason in the coordination thread.
- [ ] **4. Test payee addresses.** Create (or name) **two** more public addresses per network that the maintainer controls: one
      is the correct payee, the other is the "wrong payee" of the test plan. Public addresses only. A Solana payee can receive
      USDC only through a USDC token account: C3 confirms before the first payment whether it has to be created first.
- [ ] **5. Limits in Levyrail for the two test wallets, required** (ADR-009 §2.4; Solana addresses: ADR-019a §3.1): Dashboard →
      Wallet limits, signed in as a user of the staging org. Per payment and per day as low as the tests allow (a few cents per
      payment), approved recipients = only the test payee addresses of step 4. Without a limit row a proposal is refused
      (`wallet_not_registered`). The Solana limit works only once C1's change for Solana addresses is on staging. These limits
      stop the test agent's proposals made **through Levyrail** above them; they cannot stop a transfer made with the key outside
      Levyrail. The real cap is the small balance of step 3.
- [ ] **6. Register the Base Builder Code** on base.dev (ADR-019a §4), following that site's current instructions (C3 adds the exact steps once known; none are invented here). The code is
      **public**, not a secret: post it in the coordination thread for C3, who puts it in the SDK constant. Nothing is configured in Render for it.
      It does not change verification (ADR-019a §4(b)); it only attributes payments made through the Levyrail SDK on a facilitator
      that supports the extension.
- [ ] **7. Hand the six public addresses (one test wallet and two payees per network) to C3 and C4 in the coordination thread**, never a key or a seed.
- [ ] **8. Turn the switch on, staging only, when the coordinator or C3 says the chain code is on staging.** Order matters: the
      **worker first, then the API**. If the API is `on` while the worker is still `off`, the API plans a check that the worker then ends
      `network_disabled`, for good. Render → `levyrail-worker` (staging) → Environment → `LEVYRAIL_X402_MAINNET` = `on`, Save only,
      _Deploy a specific commit_; then the same on `levyrail-api` (staging). Production keeps `off` until its own window.
      To stop at any moment, the other way round: **API first, then worker**, each set to `off`, Save only, deploy the commit
      currently live. Checks already queued end `network_disabled` (terminal), new Base mainnet payments go back to self-reported, and a
      Solana mainnet proposal is refused (`422`).

### Checks after the staging worker runs the commit

- [ ] `/ready` of staging answers 200 with a small `heartbeat_age_ms`; the worker log names the **labels** of the four new sources
      and never a URL. A URL in any log line: rotate that key at once and report it as a finding (no detail in public).
- [ ] One small payment on each network from the test wallet to the correct payee. The receipt reads `VERIFIED` with both sources
      named by label, or `UNKNOWN` `pending_finality` first and `VERIFIED` after finality (ADR-019 §2.5).
- [ ] The failure and unknown cases are run by the test plan (C3, C4, Codex, C7), not by hand: wrong amount, wrong payee, late or
      expired, a source that disagrees, finality. A result of `VERIFIED` where the plan expects `FAILED` or `UNKNOWN` is a
      hard-rule finding (rule 6): stop the tests, report ID and severity in the coordination thread, change nothing on chain.

### What stays true on staging

- **Pending, before the first payment:** the coordinator wants staging traffic labelled as test on the public numbers page
  real numbers only from production. ADR-019 §2.9 treats a mainnet payment as real (signed, publishable), so
  until the PR that does the labelling is on staging, **do not publish a staging receipt of these payments**.
- A test payment is a real transfer of a few cents on a real network. It cannot be undone, so every payment is one the plan names.
  Levyrail holds no customer funds and moves no money here; it only reads the chain, and the payer is the maintainer's own test
  wallet.
- When the tests end, move what is left in the two wallets back to a wallet the maintainer owns, on the same network (Base to Base, Solana to Solana) and keep the keys in the password
  manager. Do not delete the keys while receipts reference these addresses.

## 5. Production (Base mainnet and Solana mainnet), later

Production variables and mainnet go live in the production window the maintainer sets, not before. Same steps as §3 with the four
mainnet variables, **plus**:

- [ ] The production worker gets mainnet sources only. (The staging worker may hold both kinds, §4; the two are different
      variables, so one never replaces the other.)
- [ ] Make a test payment of a small amount from a wallet the maintainer owns. The receipt must read `VERIFIED` with both sources
      named by label in the evidence. While the transaction is not yet final it reads `UNKNOWN` `pending_finality` and is
      re-checked on its own (ADR-019 §2.5). `UNKNOWN` `no_sources` means fewer than two usable sources are configured (§7).
      `source_unreachable` or `sources_disagree` that lasts until `finality_timeout` means a source is down or the two disagree.
      Do not offer the check to customers until two such test payments read `VERIFIED`.

Levyrail holds no customer funds and moves no money in this feature. It only reads the chain.

## 6. Changing or revoking a source

- **A key may have leaked, or a provider changes:** create a new key at the provider, edit the one variable in Render, Save only,
  deploy the worker commit currently live, then revoke the old key at the provider. Between the two steps the other source still
  answers, so a check may stay `unknown` for a short time and is re-checked, never `VERIFIED` on one source. Keep the new label and host
  different from the other source's.
- **A provider is down for long:** change one source to a third operator the same way. Do not set both to one operator.
- **Remove a network:** delete one or both variables of that network, Save only, and deploy the worker commit currently live;
  checks on it end `unknown` `no_sources`.

## 7. If something is wrong

- **Receipts stay `UNKNOWN` with `no_sources`:** fewer than two usable sources on that network. That result is terminal and has
  no re-check (ADR-019 §2.6), so a payment checked before the fix is not re-read on its own. Check the two variables exist on
  the worker (not the API), have the `label|URL` form, use `https`, and that the labels and hosts differ.
- **`sources_disagree`:** the two operators gave different answers (a block hash, finality or the transfer; also a receipt from a
  block that was reorged out, ADR-019 §2.4). It is an `unknown`, not a failure, and the worker re-checks it on its own for up to
  24 hours. After that it ends `finality_timeout` and is listed for manual review. If it repeats across payments, replace one
  operator (§6).
- **Never** copy a URL, key or seed phrase into a ticket. Report the label and the time only.
