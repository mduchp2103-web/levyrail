import { describe, it } from "vitest";

// #278 comment 7651788057. Base first, Solana second.
// Activation needs C3's published interface and the implemented operation.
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
