# ADR-024 — An AgentKit action provider for Levyrail

- Status: **Proposed** (wave 2; coordinator 7736764842)
- Date: 2026-12-15
- Ticket: AgentKit plugin · hard rules 1, 2, 5, 6, 8, 10 and 16
- Agreed so far: the interface sketch on #278 (C3 7737558256). This ADR replaces its action names
  (§2.2). An independent review of the first draft changed §2.1–§2.3 and §4.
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

`@levyrail/agentkit` in `integrations/agentkit/`, Apache-2.0, as the other client libraries. The
PR that creates it adds its row to `LICENSING.md` and its own `LICENSE` and `NOTICE`.

- **Dependencies:**
  - `@levyrail/sdk` (workspace).
  - Peer dependencies, each with a tested minimum version:
    - `@coinbase/agentkit` and `zod`;
    - the Solana libraries that AgentKit's Solana wallet provider already requires, to build the
      transaction.
  - The EIP-3009 typed data and the x402 payment header are written in the package, with vectors.
  - Any other runtime dependency is named and justified in the PR that adds it.
  - AgentKit is a peer dependency the package never imports. `src/agentkit.ts` states only the part
    of its types the package uses; `tsc` checks it against the declarations of the pinned version,
    vendored unchanged with that version and each file's SHA-256 in a header. The workspace installs
    no peer by itself, so AgentKit is not in the repository's install. An isolated check, with its
    own committed npm lockfile outside the workspace and `npm ci`, runs the package against the real
    AgentKit; its output goes in each PR of the package until a CI job runs it. The peer range is
    the tested minimum up to the next breaking version (`^`), never `*`.
- **Entry:** `levyrailActionProvider({ apiKey, baseUrl? })` returns an `ActionProvider`. `apiKey` is
  required and is the agent's Levyrail API key. `baseUrl` defaults to the production origin and
  follows the SDK's rule: `https://`, or `http://` to a loopback host only.
- **Scope:** every call goes through `@levyrail/sdk` to the public v1 API with that key. Tenant
  scope (org, client, agent) comes from the key on the server (rule 2); no action takes an org,
  client or agent id as input. No new route.
- **Networks:** `supportsNetwork` maps AgentKit's network description to CAIP-2. EVM `chainId` 8453
  and 84532 map to `eip155:<chainId>`; the Solana mainnet and devnet network ids map to the CAIP-2
  ids of ADR-019a §3.1. It answers true only for networks on the closed list of ADR-009 as amended
  by ADR-019a §3.1. Which of them Levyrail accepts, and whether mainnet is on, is the server's
  answer; the package never decides it.
- **Wallets:** version 1 supports wallet providers whose own key signs. On EVM that is EIP-712
  typed-data signing by an externally owned account. On Solana, the wallet signs the transfer as
  the owner of its token account; under the x402 `exact` scheme the facilitator named in the
  entry's `extra.feePayer` pays the fee and sends the transaction. A smart-contract wallet, or a
  provider that signs neither way, is refused before any Levyrail call, with a message.

### 2.2 The actions

The actions are named after the MCP server's tools (`propose_action`, `check_budget`, `get_action`,
`list_actions`, `report_result`, `get_receipt`), plus `pay_x402`. The provider's name is
`levyrail`. AgentKit may prefix each action's name with the provider's name; the package's tests pin
the names an agent actually sees.

- The six plain actions take the MCP tools' input schemas from one shared module, so the two cannot
  drift. A test runs both against the same mock and requires the same answers.
  - The MCP server uses zod 4 and AgentKit zod 3, and a schema of one major is not a schema of the
    other. So the module, `TOOL_INPUTS` in `@levyrail/sdk`, states each input once as **data**:
    field names, types, patterns, bounds, whether optional, descriptions, and the object checks
    (such as "items only with `state` `reported`"). It imports no zod.
  - One builder per zod major turns that data into schemas with the `z` it is given: zod 4 in the
    MCP server, zod 3 in this package.
  - A test builds both from the module and requires that they accept and refuse the same table of
    inputs, bounds included, and that their JSON Schemas are equal after a stable key sort. Money is
    never a number in either builder: an amount is a decimal string of micro-units, and a JSON
    number in its place is refused by both (rule 1).
  - What each tool does with its parsed input is stated once as well, as `createToolCalls` in
    `@levyrail/sdk`, with the tools' descriptions (`TOOL_DESCRIPTIONS`). It holds the calls through
    the SDK, the notes for the agent, the error as the spec lists it, and the redaction of the key
    and the execution token. The MCP server and this package only wrap its answers in their own
    result shapes, so the two give the same answers by construction.
- `report_result` refuses an `x402.payment` action and names `pay_x402`. Such an action is reported
  only by `pay_x402`, which holds its token and sends the full `x402` block (ADR-009 §2.6).

### 2.3 `pay_x402`

Input: `action_id` and `resource_url`, the full URL with its query. The payload stores the query
only as a hash (ADR-009 §2.3a), so the URL must come from the agent. Every check below happens
**before** the token is requested. A stop there leaves the action `AUTHORIZED` and
`NOT_STARTED`: no token exists, and the hold placed at proposal is released when the action expires
or is cancelled (ADR-009 §2.4). Steps, in this order:

1. **Read the action.** It must be of type `x402.payment`, with `authorization` `AUTHORIZED` and
   `execution` `NOT_STARTED`. Any other execution state is refused, with that state and the receipt
   link. Requesting the token moves the action to `DISPATCHING`, so a second call, in this process
   or another, cannot pay it again.
2. **The payer.** The wallet provider's address and network must equal the payload's `wallet` and
   `network`. EVM addresses are compared lower-cased; Solana addresses exactly (ADR-019a §3.1).
   Otherwise the payment would fall outside the wallet limit and could not be bound.
3. **The resource.** `resource_url`'s origin and path must equal the payload's `resource`. When it
   has a query, its SHA-256 must equal `resource_query_sha256`. Without a query, that key must be
   absent. Version 1 pays `GET` resources only, since the payload names no method.
4. **The price.** One unpaid `GET` of `resource_url`, following no redirect, must answer `402`. The
   package keeps the `accepts` entries whose `scheme` is `exact` and which match the payload
   exactly:
   - network: the entry's name mapped to CAIP-2;
   - asset: the token contract on EVM, the mint on Solana;
   - `payTo` (EVM lower-cased, Solana exact);
   - amount: v1 `maxAmountRequired` or v2 `amount`, as an atomic integer.

   Exactly one entry must match; none or several stops with an error naming the fields. On Solana,
   an entry with the seller's own `extra.memo` stops here. That is stricter than ADR-019a §3.4,
   where such a payment proceeds and ends `unbound_transfer`. It is a deliberate difference: this
   package never pays what Levyrail cannot bind.

5. **The token.** The provider first marks the action as taken in memory, as one atomic
   test-and-set, so two calls in one process cannot both pass. It then requests the token through
   the SDK, with the `Idempotency-Key` `agentkit-token-<action_id>-<random>`, where the random part
   is drawn once per call. A second call, in this process or another, therefore cannot share the
   token: it gets a `409` (`token_already_issued`, or `action_not_executable` once the first token
   has moved the action on; ADR-007 §2.3). Any `409` stops, and nothing is paid. A replay of the
   token after a restart is not needed, because step 1 refuses that call. A refusal (for example
   `wallet_limit_changed`, the kill switch, or an authorization that is no longer valid) stops with
   that problem code; nothing is paid. A definite refusal clears the in-memory mark; any other
   ending keeps it. If the token request's outcome stays unknown after the SDK's retries, a token
   may exist. The call stops without paying, and its text says the action may end `UNKNOWN` when
   that token expires.
6. **Sign** with the wallet provider:
   - **EVM:** an EIP-3009 `transferWithAuthorization`:
     - `nonce` is the token's `x402.nonce`;
     - the EIP-712 domain's `verifyingContract` is the approved asset;
     - `validBefore` is no later than the token's expiry, or the entry's `maxTimeoutSeconds` from
       now, whichever comes first.

     When the server declares the `builder-code` extension, Levyrail's code is added as one service
     code `s` (ADR-019a §4).

   - **Solana:** the transfer, followed by exactly one Memo v2 instruction. It carries the nonce
     as 64 lower-case hex without `0x`, and lists the paying wallet as its one signer account
     (ADR-019a §3.3–§3.4, as amended by C4's finding F1).

   If signing fails or the wallet refuses, nothing has left the process. The action reports `failed`
   without a transaction, and the hold is released.

7. **Pay once.** The `GET` with the payment header is sent **once**, following no redirect.
8. **Report** through the SDK with the held token. The report's `x402` block takes the payer,
   `pay_to`, amount, network and asset from what was signed, and only `transaction` from the
   settlement answer (ADR-009 §2.6). Once step 7 has sent the payment, it may settle until
   `validBefore` on EVM, or until its blockhash expires on Solana, whatever the answer says
   (ADR-009 §2.4: unknown is never assumed unpaid). So:
   - success with a transaction id: `succeeded`, with the full block;
   - failure with a transaction id: `failed`, with that transaction (the hold stays `HELD`; the
     on-chain check decides);
   - **any other answer, including a failure without a transaction id, no answer, or one that
     cannot be read:** `unknown`, with the transaction id if one is known. `failed` without a
     transaction is used only before step 7.

   The report has its own `Idempotency-Key`, `agentkit-report-<action_id>-<random>` with the same
   random part, and is safe to repeat (spec §4.2). It is retried as the SDK retries, then resent in
   process with the same key a bounded number of times. If it never arrives, the token expires and
   the action becomes `UNKNOWN` (ADR-007 §2.5) for a person to resolve. The returned text gives the
   transaction id and says so.

   A crash between steps 5 and 7 has the same ending: nothing was paid, but the action becomes
   `UNKNOWN` when the token expires and keeps its hold until a person resolves it.

**Unknown outcome (rule 5).** The paid request is never sent twice, after a timeout, an error or a
second call. A second call stops at step 1, when it reads the action past `NOT_STARTED`, or at
step 5, when its token request gets `token_already_issued`. Only one call can ever hold the token.
Levyrail's on-chain check (ADR-019) decides `VERIFIED`, `FAILED` or `UNKNOWN`. When the outcome is
not known, the returned text says the payment may have happened and must not be repeated.

**Keys.** The package never reads, stores or logs a private key or seed. Signing happens only
through the wallet provider the developer configured. The Levyrail API key never appears in an
error, log line or returned text.

**Text.**

- Returned text says "payment sent; Levyrail will verify it on chain", never "verified" or "paid".
- On a test network it says "test network".
- The Builder Code is described only as "Levyrail's code is attached when you pay through this
  package" (ADR-019a §4(a)).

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
  flag decide (ADR-009, ADR-019, ADR-019a §3.1).
- **Paying a seller-memo `402` unbound,** as ADR-019a §3.4 allows the SDK: this package's purpose
  is a payment Levyrail can bind.

## 4. Tests

The tests use a fake wallet provider for EVM and Solana, the existing mock API
(`tests/contract/mock`) and a fake paid resource.

- **The six plain actions:** the same schemas and answers as the MCP server's; the action names an
  agent sees are pinned; `report_result` refuses `x402.payment`.
- **`pay_x402` stops before the token, with nothing requested from Levyrail after the read, when:**
  - the action is not `AUTHORIZED`, or its execution is past `NOT_STARTED` (a second call after a
    restart is one such case);
  - the payer or the network differs;
  - the origin, the path, the query hash, or the query's presence differs;
  - a redirect is answered;
  - there is no `exact` entry, or each field of a `402` entry differs in turn;
  - several entries match;
  - a Solana seller memo is set;
  - the wallet is a smart-contract wallet.
- **`pay_x402` stops at the token, with nothing paid,** on `wallet_limit_changed`, the kill switch,
  or an expired authorization.
- **It signs and pays exactly as specified:**
  - the token's nonce (EVM) and memo (Solana), with exactly one memo;
  - `verifyingContract` and the bounded `validBefore`;
  - the service code only when the server declares the extension.
- **It pays once:** the paid request is sent once after a timeout, an error, or a second call.
- **It reports from the settlement answer:**
  - `succeeded` with the full block, its fields taken from what was signed;
  - `failed` with a transaction;
  - `unknown` for a failure answer without a transaction id, after the payment was sent;
  - `failed` without a transaction when signing fails;
  - a report call that fails is resent with the same key, then the text names the transaction.
- **One holder of the token:** two concurrent calls, in one process and in two processes; exactly
  one pays and the other stops on a `409`, whichever code it carries. A token request with no
  answer stops without paying.
- **Text:** the test-network wording; no key-shaped string in any error, log line or answer.
- **Tenants:** two keys see only their own actions.

## 5. Plan

1. This ADR (docs only, core; C4 is the gate).
2. The package with the six plain actions and the shared schema module (C3).
3. `pay_x402`, after ADR-019/019a's contract and the SDK's nonce, memo and service code
   (ADR-019 §6 step 4).
4. Staging: an AgentKit agent with the staging wallet pays a test-network resource end to end;
   mainnet with the flag on, once the maintainer funds the wallet.
