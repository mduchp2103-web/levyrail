// ADR-009 §2.3: the closed list as `GET /v1/wallets/limits` shows it (api-spec §4.14).
import { describe, expect, it } from "vitest";
import { x402AssetList, x402AssetOf } from "../src/assets.js";

describe("x402AssetList", () => {
  it("is USDC on Base and its test token on Base Sepolia, nothing else, ordered", () => {
    expect(x402AssetList()).toEqual([
      {
        network: "eip155:8453",
        asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        symbol: "USDC",
        decimals: 6,
        testnet: false,
      },
      {
        network: "eip155:84532",
        asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
        symbol: "USDC",
        decimals: 6,
        testnet: true,
      },
    ]);
  });
  it("agrees with x402AssetOf for every entry", () => {
    for (const a of x402AssetList()) expect(x402AssetOf(a.network, a.asset)).not.toBeNull();
  });
});
