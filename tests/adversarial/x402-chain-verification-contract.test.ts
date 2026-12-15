import { describe, it } from "vitest";

// ADR-019 (#1321) and ADR-019a (#1325). Base first, Solana second.
// Activation needs the implemented chain reader, worker and any relevant API operation.
describe.each(["Base", "Solana"])("x402 %s chain verification (#278)", () => {
  it.todo("#278 transaction absence, wrong chain or wrong token never yields VERIFIED");
  it.todo("#278 an amount below the approved amount by one minor unit never yields VERIFIED");
  it.todo("#278 the transfer recipient and payment identifier must match the approved action");
  it.todo("#278 one transaction cannot verify two actions, including across two tenants");
  it.todo("#278 insufficient confirmations and a reorg cannot leave unsupported VERIFIED evidence");
  it.todo("#278 a failed or reverted transaction gets the specified failure outcome");
  it.todo(
    "#278 invalid, slow, unavailable or conflicting RPC answers fail closed with bounded retries",
  );
  it.todo("#278 RPC credentials are absent from errors, logs, receipts and responses");
  it.todo("#278 settled spend and wallet limits remain correct across split payments");
});

describe("implemented x402 chain contracts (ADR-019, ADR-019a, ADR-004c)", () => {
  it.todo("#1321 token issue and replay reuse the unique nonce stored for the action");
  it.todo("#1321 accepts only a final Base transfer bound to the action's stored nonce");
  it.todo("#1325 binds the Solana transfer to the action memo and the approved amount");
  it.todo("#1321 a transfer bound to another nonce is UNKNOWN unbound_transfer");
  it.todo("#1321 two independent sources must agree before positive verification");
  it.todo("#1321 recheckable results stop at the documented time and attempt limits");
  it.todo("#1325 recognizes a valid Base Builder Code suffix without changing payment matching");
  it.todo("#1325 attribution metadata does not satisfy the payment binding");
  it.todo("#1342 concurrent and split payments respect wallet and cumulative budget limits");
  it.todo("#1342 records a late settlement against the ADR's correct accounting month");
});

describe("payment rollout and provider gates (ADR-019a, ADR-024)", () => {
  it.todo("#1437 enforces the published source-count and label rules before accepting evidence");
  it.todo("#1427 keeps mainnet reads disabled by default");
  it.todo("#1427 refuses a payment above the configured mainnet limit");
  it.todo("#1419 routes an AgentKit payment through the normal policy and approval gates");
});
