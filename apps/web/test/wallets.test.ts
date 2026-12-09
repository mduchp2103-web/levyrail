import { describe, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import {
  ADDRESS,
  atomicToDecimal,
  createWalletsApi,
  decimalToAtomic,
  findAsset,
  type WalletAsset,
} from "../src/wallets.js";

const USDC_BASE: WalletAsset = {
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  symbol: "USDC",
  decimals: 6,
  testnet: false,
};
const USDC_SEPOLIA: WalletAsset = {
  network: "eip155:84532",
  asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
  symbol: "USDC",
  decimals: 6,
  testnet: true,
};

describe("wallet limits module (api-spec §4.14)", () => {
  it("calls the two session routes with the whole object and nothing else", async () => {
    const calls: unknown[][] = [];
    const client = {
      request: (...args: unknown[]) => {
        calls.push(args);
        return Promise.resolve({});
      },
    } as unknown as ApiClient;
    const api = createWalletsApi(client);
    await api.listWalletLimits();
    const body = {
      network: "eip155:8453",
      asset: USDC_BASE.asset,
      wallet: "0x" + "ab".repeat(20),
      max_per_payment: "1000000",
      max_per_day: null,
      max_per_month: "0",
      allowed_recipients: null,
      if_version: null,
    };
    await api.setWalletLimit(body);
    expect(calls).toEqual([
      ["GET", "/v1/wallets/limits"],
      ["PUT", "/v1/wallets/limits", body],
    ]);
  });

  it("shows an atomic amount exactly in the asset's decimals, never rounded", () => {
    expect(atomicToDecimal("0", 6)).toBe("0");
    expect(atomicToDecimal("1", 6)).toBe("0.000001");
    expect(atomicToDecimal("1500000", 6)).toBe("1.5");
    expect(atomicToDecimal("1000000", 6)).toBe("1");
    expect(atomicToDecimal("123456789", 0)).toBe("123456789");
    // 78 digits with 18 decimals: far beyond a JS number, still exact.
    const big = "9".repeat(78);
    expect(atomicToDecimal(big, 18)).toBe(`${"9".repeat(60)}.${"9".repeat(18)}`);
    expect(atomicToDecimal("01", 6)).toBeNull();
    expect(atomicToDecimal("-1", 6)).toBeNull();
    expect(atomicToDecimal("1.5", 6)).toBeNull();
    expect(atomicToDecimal("1" + "0".repeat(78), 6)).toBeNull();
  });

  it("reads a decimal in the asset's decimals into atomic units, refusing what does not fit", () => {
    expect(decimalToAtomic("1.5", 6)).toBe("1500000");
    expect(decimalToAtomic(" 0.000001 ", 6)).toBe("1");
    expect(decimalToAtomic("0", 6)).toBe("0");
    expect(decimalToAtomic("000.10", 6)).toBe("100000");
    expect(decimalToAtomic("7", 0)).toBe("7");
    expect(decimalToAtomic("0.0000001", 6)).toBeNull(); // more decimals than the asset has
    expect(decimalToAtomic("1.5", 0)).toBeNull();
    expect(decimalToAtomic("", 6)).toBeNull();
    expect(decimalToAtomic("1,5", 6)).toBeNull();
    expect(decimalToAtomic("-1", 6)).toBeNull();
    expect(decimalToAtomic("1e6", 6)).toBeNull();
    expect(decimalToAtomic(".5", 6)).toBeNull();
    expect(decimalToAtomic("9".repeat(73), 6)).toBeNull(); // 79 digits: above what the API takes
    expect(decimalToAtomic("9".repeat(72), 6)).toBe(`${"9".repeat(72)}000000`);
  });

  it("round-trips every amount it shows", () => {
    for (const [a, d] of [
      ["0", 6],
      ["1", 18],
      ["120000000000000000000", 18],
      ["42", 0],
    ] as const) {
      const shown = atomicToDecimal(a, d);
      expect(shown).not.toBeNull();
      expect(decimalToAtomic(shown ?? "", d)).toBe(a);
    }
  });

  it("finds an asset only on its own network, any spelling of the address", () => {
    const list = [USDC_BASE, USDC_SEPOLIA];
    expect(findAsset(list, "eip155:8453", USDC_BASE.asset.toUpperCase().replace("0X", "0x"))).toBe(
      USDC_BASE,
    );
    expect(findAsset(list, "eip155:8453", USDC_SEPOLIA.asset)).toBeUndefined();
    expect(findAsset(list, "EIP155:8453", USDC_BASE.asset)).toBeUndefined();
    expect(findAsset(undefined, "eip155:8453", USDC_BASE.asset)).toBeUndefined();
  });

  it("an address is 0x and 40 hex digits", () => {
    expect(ADDRESS.test("0x" + "aB".repeat(20))).toBe(true);
    expect(ADDRESS.test("0x" + "a".repeat(39))).toBe(false);
    expect(ADDRESS.test("ab".repeat(21))).toBe(false);
    expect(ADDRESS.test("0x" + "g".repeat(40))).toBe(false);
  });

  it("refuses an asset's decimals that are not a whole number from 0 to 36, instead of a wrong amount", () => {
    for (const d of [Number.NaN, -1, 1.5, 37, undefined as unknown as number]) {
      expect(atomicToDecimal("5", d)).toBeNull();
      expect(decimalToAtomic("1.5", d)).toBeNull();
    }
    expect(atomicToDecimal("1", 36)).toBe(`0.${"0".repeat(35)}1`);
    expect(decimalToAtomic(`0.${"0".repeat(35)}1`, 36)).toBe("1");
    expect(decimalToAtomic("9".repeat(42), 36)).toBe(`${"9".repeat(42)}${"0".repeat(36)}`);
    expect(decimalToAtomic("9".repeat(43), 36)).toBeNull();
  });

  it("a huge paste is refused at once, not parsed", () => {
    const started = performance.now();
    expect(decimalToAtomic("9".repeat(4_000_000), 6)).toBeNull();
    expect(decimalToAtomic(`${"0".repeat(4_000_000)}1`, 6)).toBe("1000000");
    // A long run of zeros before a digit past the precision (quadratic with a /0+$/ regex).
    expect(decimalToAtomic(`1.${"0".repeat(100_000)}1`, 6)).toBeNull();
    expect(decimalToAtomic(`1.5${"0".repeat(100_000)}`, 6)).toBe("1500000");
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("is strict about the shape of the text, and exact about zeros", () => {
    for (const t of ["1.", "+1", "١", "１", "1 000", "0x10", "1_000"]) {
      expect(decimalToAtomic(t, 6)).toBeNull();
    }
    // Zeros after the asset's precision change nothing, so the amount is still exact.
    expect(decimalToAtomic("1.5000000", 6)).toBe("1500000");
    expect(decimalToAtomic("1.0", 0)).toBe("1");
    expect(decimalToAtomic("1.0000001", 6)).toBeNull();
    expect(decimalToAtomic(`${"9".repeat(72)}.999999`, 6)).toBe("9".repeat(78));
    expect(atomicToDecimal("9".repeat(78), 6)).toBe(`${"9".repeat(72)}.999999`);
  });
});
