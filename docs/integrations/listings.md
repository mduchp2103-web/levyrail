# Listing texts (x402 ecosystem, awesome-x402, MCP registry)

- Status: **draft, not published anywhere**. The coordinator asked for these texts on #278
  (7676453405). They are submitted only from 7/1/2027, and only once each claim below is true.
- Owner: C3. C6 opens the listing PRs in the outside repositories from 16/12 (the coordinator's
  plan), using the text as it is here on that day.
- **Rule:** every sentence is tied to a condition in the table of §4. Before submitting, the person
  checks each condition. A sentence whose condition does not hold is deleted, never softened. A
  listing never says "verified" about a payment that Levyrail did not read on chain, and never
  states a number (users, receipts, volume) that is not on the public metrics page at that moment.

## 1. One line (for lists with a single line per entry)

> Levyrail: approval, limits and on-chain verified receipts for AI agents that pay with x402 (Base
> and Solana). The agent pays with its own wallet; Levyrail never holds funds.

## 2. Short description (x402.org ecosystem; about 60 words)

> Levyrail puts a control layer in front of an AI agent's actions, x402 payments included. A person
> sets per-wallet limits and approves, and the agent pays with its own wallet. Then Levyrail reads
> the payment on chain (Base, Solana) from two independent sources, and issues a receipt signed
> with Ed25519. Anyone can check that receipt with the open-source verifiers. Levyrail holds no keys
> and no funds.

## 3. MCP registry description (`server.json` `description`; at most 100 characters, to check)

> Ask before acting: approvals, wallet limits and verifiable receipts for agent actions.

The MCP server's own facts (package `@levyrail/mcp-server`, MIT, the tools it exposes) come from
`packages/mcp-server` and `docs/integrations/mcp-server.md` on the day. `mcpName` and `server.json`
arrive in the 0.1.1 PR after the npm publish (#278 7650797818).

## 4. What must be true before each claim is used

The second column states what was true when this draft was written (13/12/2026). The checker of a
listing fills in the third.

| Claim                                                   | On 13/12/2026                                                                                        | Condition before use                                                                                                                                     |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| per-wallet limits, approval before an x402 payment      | **live** (`docs/integrations/x402.md`: limit routes and the `x402.payment` steps are served)         | still live on production                                                                                                                                 |
| "the agent pays with its own wallet; no keys, no funds" | true by design (ADR-009, hard rule 10)                                                               | unchanged                                                                                                                                                |
| "reads the payment on chain", "Base", "Solana"          | **not yet**: ADR-019/019a are merged, but there is no code. Today an x402 receipt is `self_reported` | the chain check is merged and deployed for that network, **mainnet** included; one real mainnet payment has a receipt whose `chain_payment` check passed |
| "from two independent sources"                          | decided (ADR-019 §2.6), not built                                                                    | the production worker has two RPC sources configured for that network (C2's runbook)                                                                     |
| "receipt signed with Ed25519"                           | **not yet**: ADR-018/018a are merged, but the worker does not sign yet                               | production signs receipts, and `/.well-known/levyrail-receipt-keys.json` serves the key                                                                  |
| "open-source verifiers"                                 | **not yet**: `verifyReceipt` (TS) and `levyrail.verify_receipt` (Python) are specified, not written  | both are published (npm `@levyrail/sdk`, PyPI `levyrail[verify]`), and their source is public under MIT                                                  |
| MCP server installable                                  | the package exists at 0.1.0 (MIT); publishing waits for Đức                                          | `npx @levyrail/mcp-server` works from the public registry                                                                                                |

## 5. What these texts never say

- that Levyrail is a wallet, a facilitator, a payment processor or a custodian;
- any tax, invoice or compliance claim (hard rule 10);
- "secure", "trustless", "guaranteed" or "audited" (the audit of 23/12 is internal);
- the names of customers or partners, or any metric not on the public metrics page.
