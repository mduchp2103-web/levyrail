# ADR-024 — An AgentKit action provider for Levyrail

- Status: **Proposed** (wave 2; coordinator 7736764842)
- Date: 2026-12-15
- Ticket: AgentKit plugin · hard rules 1, 2, 5, 6, 8, 10 and 16
- Agreed so far: the interface sketch on #278 (C3 7737558256). This ADR replaces its tool names with
  the MCP server's (§2.2).
- Follows: ADR-009 (the `x402.payment` type), ADR-019 and ADR-019a (the nonce, the memo and the
  Builder Code service code). It changes no API, schema or receipt meaning. It is an ADR because it
  adds a published package that signs payments in the agent's wallet (rule 8).
- Owner of the code that follows: C3 (`integrations/agentkit/**`, its tests, its README and the
  integration guide). Nothing in `apps/**` or `packages/db/**` changes.

## 1. Context

AgentKit is an open-source toolkit for agents that hold an on-chain wallet. A developer adds
capabilities to an agent as _action providers_: named actions, each with a zod schema and a
function that receives the agent's wallet provider. Agents built on it pay for resources with
x402 from that wallet. Levyrail already offers the same steps to agents through the MCP server
(`@levyrail/mcp-server`) and the SDK (`@levyrail/sdk`). An action provider puts them where these
agents already are, and makes the Levyrail nonce (ADR-019 §2.3), the Solana memo (ADR-019a §3.4)
and the Builder Code service code (ADR-019a §4) part of how such an agent pays.

## 2. Decision

### 2.1 The package

`@levyrail/agentkit` in `integrations/agentkit/`, Apache-2.0, as the other client libraries
(`LICENSING.md`).

- **Dependencies:** `@levyrail/sdk` (workspace), and `@coinbase/agentkit` and `zod` as **peer**
  dependencies with a tested minimum version. No other runtime dependency.
- **Entry:** `levyrailActionProvider({ apiKey, baseUrl? })` returns an `ActionProvider`. `apiKey` is
  required and is the agent's Levyrail API key. `baseUrl` defaults to the production origin and
  follows the SDK's rule: `https://`, or `http://` to a loopback host only.
- **Scope:** every call goes through `@levyrail/sdk` to the public v1 API with that key. Tenant
  scope (org, client, agent) comes from the key on the server (rule 2); no action takes an org,
  client or agent id as input. No new route.
- **Networks:** `supportsNetwork` is true for the networks of ADR-009's closed list. Which of them
  Levyrail accepts is the server's answer, including whether mainnet is on; the package never
  decides it.

### 2.2 The actions

The names are the MCP server's tools with a `levyrail_` prefix, since an agent mixes action
providers. Each takes the same input as the MCP tool and returns its answer as JSON text.

| Action                    | What it does                                                       |
| ------------------------- | ------------------------------------------------------------------ |
| `levyrail_propose_action` | `POST /v1/actions`, as MCP `propose_action`                        |
| `levyrail_check_budget`   | as MCP `check_budget`                                              |
| `levyrail_get_action`     | as MCP `get_action`                                                |
| `levyrail_list_actions`   | as MCP `list_actions`                                              |
| `levyrail_report_result`  | as MCP `report_result`                                             |
| `levyrail_get_receipt`    | as MCP `get_receipt`                                               |
| `levyrail_pay_x402`       | pays an **approved** `x402.payment` action from the agent's wallet |

The six plain actions share the MCP server's input schemas through one module, so the two cannot
drift. A test runs both against the same mock and requires the same answers.

### 2.3 `levyrail_pay_x402`

Input: `action_id`. Steps, in this order:

1. Read the action. Its status must be `APPROVED` and its type `x402.payment`. Anything else is an
   error returned to the agent; nothing is paid.
2. Request the execution token (ADR-007), which carries `x402.nonce` (ADR-019 §2.3), with an
   `Idempotency-Key` derived from the action id. A replay therefore returns the same token and the
   same nonce.
3. Fetch the resource **only at the approved URL**, with the approved method. The `402` answer's
   `accepts` entry must match the approved snapshot exactly: network, asset, `payTo` and amount.
   Any difference stops here with an error naming the field, and nothing is signed.
4. Build the x402 `exact` payment with the agent's wallet provider:
   - **EVM:** the EIP-3009 authorization uses the token's nonce as its `nonce`, signed with the
     wallet provider's typed-data signing. When the server declares the `builder-code` extension,
     Levyrail's code is added as one service code `s` (ADR-019a §4).
   - **Solana:** the transfer is followed by exactly one Memo v2 instruction carrying the nonce as
     64 lower-case hex without `0x` (ADR-019a §3.4). A seller `extra.memo` means the payment cannot
     be bound; the action stops with an error before signing and never pays unbound.
5. Retry the request with the payment header, **once**. The settlement answer's transaction id is
   reported with `levyrail_report_result` (ADR-009 §2.6).

**Unknown outcome (rule 5).** Once the paid request has been sent, it is never sent again. If the
answer does not arrive or carries no transaction id, the action reports what is known (`unknown`,
with the transaction id when there is one) and returns. Levyrail's on-chain check (ADR-019) decides
`VERIFIED`, `FAILED` or `UNKNOWN`. The returned text says the payment may have happened and must not
be repeated.

- **In one process**, the provider marks the action as sent before the paid request goes out. A
  second call for the same action then returns that state instead of paying again.
- **Across processes**, the package has no shared state:
  - On EVM, a second payment would reuse the same nonce. EIP-3009 refuses a used authorization, so
    it cannot settle.
  - On Solana, nothing on chain stops a second transfer with the same memo. This is a stated limit:
    the README tells developers to run one provider per agent, and the second payment is left for
    Levyrail's check, never retried by the package.

**Keys.** The package never reads, stores or logs a private key or seed. Signing happens only
through the wallet provider the developer configured. The Levyrail API key never appears in an
error, log line or returned text.

**Text.** Returned text says "payment sent; Levyrail will verify it on chain", never "verified" or
"paid". The Builder Code is described only as "Levyrail's code is attached when you pay through this
package" (ADR-019a §6).

### 2.4 Release

The package is built and tested in CI like `@levyrail/mcp-server`. Publishing to npm is a later
maintainer step. The README says Levyrail is not affiliated with AgentKit's authors unless that
becomes true, and every public text about the package follows rule 10.

## 3. Rejected

- **Wrapping AgentKit's own x402 action:** its client picks a random nonce and memo, so the payment
  could not be bound (ADR-019a §3.4), and it can pay a `402` that differs from the approval.
- **An action that proposes and pays in one step:** it would hide the approval step that rule 4
  requires.
- **Retrying the paid request on a timeout:** rule 5.
- **Choosing the network or the mainnet switch in the package:** the server's networks list and its
  flag decide (ADR-009, ADR-019).

## 4. Tests

With a fake wallet provider (EVM and Solana) and the existing mock API (`tests/contract/mock`):

- schemas and answers equal to the MCP server's for the six plain actions;
- `levyrail_pay_x402`:
  - pays only an `APPROVED` `x402.payment`;
  - refuses a `402` that differs from the snapshot in each field;
  - uses the token's nonce (EVM) and memo (Solana), and exactly one memo;
  - adds the service code only when the server declares the extension;
  - refuses a seller memo;
  - never sends the paid request twice, after a timeout, an error or a second call;
  - reports the transaction id;
- no key-shaped string in any error, log or answer;
- two tenants: two keys see only their own actions.

## 5. Plan

1. This ADR (docs only, core; C4 is the gate).
2. The package with the six plain actions and the shared schema module (C3).
3. `levyrail_pay_x402`, after ADR-019/019a's contract and the SDK's nonce, memo and service code
   (ADR-019 §6 step 4).
4. Staging: an AgentKit agent with the staging wallet pays a test-network resource end to end;
   mainnet with the flag on, once the maintainer funds the wallet.
