# Debut feature 6: a spending limit for an agent's x402 wallet

Status: **proposal, for review (C4) and four founder decisions (§8).** Owner: C1. No code before
this spec is agreed; the new action type and table need an ADR (ADR-009, written once D1 is
decided; hard rule 8).

## 1. What this is, and what it is not

An agent with an x402 wallet pays for an HTTP resource by signing a payment when a server
answers `402 Payment Required`. Nothing stops it from paying too much, too often, or the wrong
party. This feature puts each such payment through Levyrail **before the agent signs**:
propose → policy → wallet limit → (approval) → execution token → the agent signs and pays →
result report → receipt.

- Levyrail **never holds the wallet's key or any funds** and never signs or sends a payment
  (hard rule 10). The mode is `delegated` only: the customer's agent executes.
- The limit binds an agent that asks first. It is a control for a cooperating agent runtime
  (SDK, MCP server, n8n node), not a lock on the chain: a key used outside Levyrail is outside
  this feature. The receipt and the web page say so.
- It reuses the existing `packages/x402-middleware` in nothing: that package is the seller
  side of an earlier direction and stays archived (ADR-001).

## 2. The action type `x402.payment`

Payload (`levyrail.x402_payment.v1`), all from the `402` answer the agent received:

| Field         | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| `wallet`      | The paying address (lower-case hex for EVM), with `network`.               |
| `network`     | CAIP-2 chain id, from a closed list (D2).                                  |
| `asset`       | The token contract address, from a closed list per network (D2).           |
| `pay_to`      | The receiving address.                                                     |
| `amount`      | Atomic units of the asset, a decimal integer string. Never a JS number.    |
| `resource`    | The `https` URL being paid for (the adapter's `target`: host and URL).     |
| `description` | Optional, at most 200 characters; shown to an approver, never interpreted. |

The adapter canonicalises addresses and the URL, refuses an unknown network or asset, and sets
the snapshot's `target` to the resource, so the existing policy conditions (`action_type`,
`target.hosts`) apply unchanged. The approval binds the snapshot hash: a changed amount,
recipient or resource is another action (hard rule 4).

## 3. Wallet limits

New table `wallet_limits`, one row per (`org_id`, `network`, `asset`, `wallet`), written only
by a person of the org through a guarded function (as the kill switch and the anomaly settings:
an agent key cannot raise its own limit); every change appends to `wallet_limit_events`.

- `max_per_payment`, `max_per_day`, `max_per_month`: atomic units of the asset (numeric
  integers, bigint in TypeScript), each optional; UTC day and UTC month on the database clock.
- `allowed_recipients`: optional list of `pay_to` addresses; when set, any other is refused.
- **No limit row for a wallet → the payment is refused** (`wallet_not_registered`). A wallet
  is controlled only once a person has said how much it may spend (default deny, rule 2).
- Nothing is converted: a limit is in the asset it names. A wallet with two assets has two rows.

## 4. The spend ledger and the check at propose

New append-only table `wallet_spend` (one row per `x402.payment` action: org, wallet key,
`amount`, and its state by events `HELD → SPENT | RELEASED`), written only by `SECURITY DEFINER`
paths in the transaction of the step that causes it (hard rule 3):

- **Propose** (after the policy decided `ALLOW` or `REQUIRE_APPROVAL`): under a row lock of the
  wallet's limit row, `held + spent (this UTC day / month) + amount ≤ limit`, and
  `amount ≤ max_per_payment`, compared as integers. Over a limit → the proposal is refused with
  `wallet_limit_exceeded` (which limit, never another wallet's figures) and nothing is held.
  Two concurrent proposals that fit only once → one is refused.
- **Released** when the action ends without a payment: rejected, cancelled, expired, or the
  report says `failed`.
- **Spent** when the report says `succeeded`.
- **Unknown stays held** (hard rule 5): a token that expired, or a report `unknown`, keeps the
  amount counted until a person resolves the action (`POST /v1/actions/{id}/resolution`) as
  paid or not paid. Levyrail never assumes a payment did not happen.
- The cost budget of LEV-004 is untouched: a payment is the customer's money moving, not a
  cost Levyrail meters. The action's cost estimate stays what the customer states (usually 0).

## 5. Report, verification and the receipt

- The result report carries the settlement the agent got back: `transaction` (hash) and
  `payer`, in `external_action_id` and a typed `x402` block.
- Verification (D3): version 1 has **no independent read**, so the evidence level is
  `self_reported` and verification stays `NOT_CHECKED`; the receipt never says `VERIFIED`
  (hard rule 6). A later version adds a check `x402_settlement` that reads the transaction from
  a configured RPC or facilitator and compares payer, recipient, asset and amount.
- The receipt shows the payment (wallet, recipient, asset, amount in atomic units and in the
  asset's decimals, resource), the limit that applied and what was left after it, and the note
  "Levyrail did not send this payment and holds no funds". Another tenant's wallet or figures
  are never shown.

## 6. Kill switch and anomaly

A kill switch (ADR-008 §2.5) already refuses the propose and the token, so it stops payments of
a cooperating agent at once. Feature 4 gains nothing new here; a later rule "payments per hour
per wallet" can use `wallet_spend`.

## 7. Tests (written first; real PostgreSQL; tenants A and B, two wallets each)

1. Adapter: canonical addresses; unknown network or asset refused; a changed amount or
   recipient is another snapshot hash; `target` is the resource.
2. No limit row → `wallet_not_registered`, nothing written. A's limit row never admits B's
   wallet, even with the same address.
3. Per payment, per day, per month: at the limit admitted, one atomic unit above refused;
   yesterday's and last month's spend do not count; two assets are counted apart.
4. Concurrency: two proposals that fit only once → exactly one, also under REPEATABLE READ.
5. Release on reject, cancel, expiry and `failed`; spent on `succeeded`; `unknown` and an
   expired token stay held until a person resolves, and the resolution moves it once.
6. `allowed_recipients`: another recipient refused.
7. Guards: an agent key cannot write a limit; the runtime role cannot write `wallet_spend`;
   tenant A reads none of B's limits or spend; append-only.
8. Receipt: the payment block, `self_reported`, never `VERIFIED`, amounts as strings.

## 8. Decisions needed (founder)

- **D1. Is this the feature?** "A limit on what an agent's own x402 wallet may pay, enforced
  when the agent asks Levyrail before signing; Levyrail holds no key and no funds." If the
  intent was a wallet Levyrail holds or funds, that contradicts hard rule 10 and needs a
  different decision.
- **D2. Networks and assets of version 1.** Recommended: USDC on Base (`eip155:8453`) and
  Base Sepolia for tests; nothing else until asked.
- **D3. Verification.** Recommended: version 1 is `self_reported` (no chain read); the
  on-chain check follows after the debut. Alternative: build the check now (an RPC endpoint in
  the environment, about two more days).
- **D4. Limits.** Recommended: per payment, per UTC day, per UTC month, and a recipient
  allow-list. Per-host limits are left to the policy (`target.hosts`).

## 9. Delivery

ADR-009 (after D1), then: adapter and contract block (with C3) → one migration
(`wallet_limits`, `wallet_limit_events`, `wallet_spend`, the propose check) → report and
resolution paths → receipt block. Each PR a whole slice. Web screen for limits: C2.
