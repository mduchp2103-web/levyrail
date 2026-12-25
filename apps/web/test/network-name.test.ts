// Walk 5, finding 7: a wallet's network reads in words, the same names as the anchors page, with no
// second "(test network)" tag (the wallet pages add "(test network: not real money)" themselves).
import { describe, expect, it } from "vitest";
import { networkName } from "../src/network-name.js";

describe("networkName", () => {
  it.each([
    ["eip155:8453", "Base"],
    ["eip155:84532", "Base Sepolia"],
    ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "Solana"],
    ["solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "Solana devnet"],
  ])("%s is %s", (id, name) => {
    expect(networkName(id)).toBe(name);
  });

  it("an unknown network, or an inherited key, shows its id as sent", () => {
    expect(networkName("eip155:1")).toBe("eip155:1");
    expect(networkName("toString")).toBe("toString");
  });
});
