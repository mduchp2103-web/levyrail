# Listing texts (x402 ecosystem, awesome-x402, MCP registry)

- Status: **draft, not published anywhere.** The coordinator asked for these texts on #278
  (7676453405). **Hold:** none is submitted before 7/1/2027. The date is a plan, not a claim.
- Owner: C3. C6 opens the listing PRs in outside repositories (the coordinator's plan), using the
  text as it stands here on that day.
- **Rule:**
  - Use the **"today"** variant unless **every** row of §4 that the **"full"** variant needs holds.
    Never mix sentences from the two.
  - Never say "verified" about a payment that Levyrail did not read on chain (§5).
  - Never state a number that is not on the public metrics page at that moment.

> **DO NOT SUBMIT A "FULL" TEXT** until its rows in §4 are checked and filled in with the PR,
> deploy and receipt that prove them.

## 1. One line (lists with a single line per entry)

**Today** (rows A, B, C):

> Levyrail: per-wallet limits and approval before an AI agent pays with x402, with a receipt for
> every action. The agent pays with its own wallet; Levyrail holds no wallet keys and no customer
> funds.

**Full** (adds rows D, F, G; add "and Solana" only with row E):

> Levyrail: limits, approval and signed receipts for AI agents that pay with x402, with the payment
> checked on chain (Base). The agent pays with its own wallet; Levyrail holds no wallet keys and no
> customer funds.

## 2. Short description (x402.org ecosystem; about 60 words)

**Today** (rows A, B, C):

> Levyrail puts a control layer in front of an AI agent's actions, x402 payments included. A person
> sets per-wallet limits and approves when the policy asks for it. The agent then pays with its own
> wallet and reports, and every action ends in a receipt. Levyrail holds no wallet keys and no
> customer funds.

**Full** (adds rows D, F, G, H; "and Solana" only with row E):

> Levyrail puts a control layer in front of an AI agent's actions, x402 payments included. A person
> sets per-wallet limits and approves when the policy asks for it, and the agent pays with its own
> wallet. Levyrail reads the payment on Base from two independent sources and signs every receipt
> with Ed25519, whatever the outcome. Anyone can check a receipt with the open-source verifiers.
> Levyrail holds no wallet keys and no customer funds.

## 3. MCP registry description (`server.json` `description`)

> Approvals, budget checks and receipts for AI agent actions: propose, wait for a person, report.

That is 95 characters. The registry schema allows 100, from memory (to check on the day). It needs
row I.

The MCP server's own facts (package `@levyrail/mcp-server`, Apache-2.0, its tools) come from
`packages/mcp-server` and `docs/integrations/mcp-server.md` on the day. `mcpName` and `server.json`
arrive in the 0.1.1 PR after the npm publish (#278 7650797818).

## 4. What must be true before each claim is used

The second column is the state when this draft was written (13/12/2026). The person who checks a
listing fills in the third column with the PR, the deploy and the receipt id.

| Row | Claim                                                                           | On 13/12/2026                                                                                                                                            | Condition before use                                                                                                                                                          | Checked (PR, deploy, receipt) |
| --- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| A   | per-wallet limits; approval before an x402 payment when the policy asks         | **live** (`docs/integrations/x402.md`: the limit routes and the `x402.payment` steps are served)                                                         | still live on production                                                                                                                                                      |                               |
| B   | "the agent pays with its own wallet; no wallet keys, no customer funds"         | true by design (ADR-009, hard rule 10). Levyrail does hold its **own** receipt-signing keys (ADR-018a), hence "wallet keys"                              | unchanged                                                                                                                                                                     |                               |
| C   | "every action ends in a receipt"                                                | live; an x402 receipt is `self_reported` today                                                                                                           | still live                                                                                                                                                                    |                               |
| D   | "reads the payment on Base", "checked on chain (Base)"                          | **not yet**: ADR-019 is on main with status Proposed, and there is no code                                                                               | the chain check is merged and deployed; one real **Base mainnet** payment has a receipt whose `chain_payment` check passed. Base Sepolia does not count (ADR-019 §2.9)        |                               |
| E   | "and Solana"                                                                    | **not yet**: ADR-019a is on main with status Proposed, and there is no code                                                                              | as D, for **Solana mainnet**, with the memo binding of ADR-019a. Devnet does not count                                                                                        |                               |
| F   | "from two independent sources"                                                  | decided (ADR-019 §2.6), not built                                                                                                                        | the production worker has two RPC sources configured for each network named (C2's runbook)                                                                                    |                               |
| G   | "signs every receipt with Ed25519, whatever the outcome"                        | **not yet**: ADR-018/018a are on main; the worker does not sign yet                                                                                      | production signs receipts, `/.well-known/levyrail-receipt-keys.json` serves the key, and one mainnet receipt shows a `signatures[]` entry that the published verifier accepts |                               |
| H   | "open-source verifiers"                                                         | **not yet**: `verifyReceipt` (TS) and `levyrail.verify_receipt` (Python) are specified, not written                                                      | both are published (npm `@levyrail/sdk`, PyPI `levyrail[verify]`) with public source under Apache-2.0                                                                         |                               |
| I   | the MCP server is installable, and does "approvals, budget checks and receipts" | the package exists at 0.1.0 (Apache-2.0 since #1365), unpublished; its tools include `propose_action`, `check_budget`, `get_receipt` and `report_result` | `npx @levyrail/mcp-server` works from the public registry; `mcpName` in `package.json` equals `server.json` `name`; `server.json` validates against the registry schema       |                               |

## 5. What these texts never say

- That Levyrail is a wallet, a facilitator, a payment processor or a custodian.
- Any tax, invoice or compliance claim (hard rule 10).
- "Verified" about a payment, unless row D or E holds for that network. Never "verified receipts"
  in general.
- "Secure", "trustless", "guaranteed" or "audited" (the audit of 23/12 is internal).
- Any partnership with, or endorsement by, Coinbase, CDP or the x402 project. A listing on an
  ecosystem page is not a partner claim, and the text must not read as one.
- The names of customers or partners, or any metric that is not on the public metrics page.
