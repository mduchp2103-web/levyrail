import { describe, expect, it } from "vitest";
import { AdapterPayloadError, SnapshotError } from "@levyrail/actions-core";
import type { Json } from "@levyrail/contracts";
import {
  X402_NETWORKS,
  X402_PAYMENT_ERROR_CODES,
  X402_PAYMENT_PAYLOAD_SCHEMA,
  x402AssetOf,
  x402PaymentAdapter,
} from "../src/index.js";

const BASE = "eip155:8453";
const SEPOLIA = "eip155:84532";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const USDC_SEPOLIA = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const WALLET = "0x1111111111111111111111111111111111111111";
const PAY_TO = "0x2222222222222222222222222222222222222222";

const payload = (over: Record<string, Json> = {}): Record<string, Json> => ({
  wallet: WALLET,
  network: BASE,
  asset: USDC,
  pay_to: PAY_TO,
  amount: "1250000",
  resource: "https://api.example.com/v1/report",
  ...over,
});
const codeOf = (p: Record<string, Json>): string => {
  try {
    x402PaymentAdapter.prepare(p);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return e.code;
    throw e;
  }
  return "ok";
};

describe("x402.payment adapter (ADR-009 §2.3, spec §7.1)", () => {
  it("is delegated only, executes nothing and plans no check in version 1", () => {
    expect(x402PaymentAdapter.types).toEqual(["x402.payment"]);
    expect(x402PaymentAdapter.modes).toEqual(["delegated"]);
    expect(x402PaymentAdapter.capabilities).toEqual({
      execute: false,
      observe: false,
      verify: false,
      report_cost: false,
    });
    expect("execute" in x402PaymentAdapter).toBe(false);
    expect("observe_result" in x402PaymentAdapter).toBe(false);
  });

  it("canonical payload: lower-case addresses, the resource is the target", () => {
    const p = x402PaymentAdapter.prepare(
      payload({
        wallet: "0x" + "AbCdEf".repeat(6) + "1234",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        pay_to: PAY_TO.toUpperCase().replace("0X", "0x"),
        resource: "HTTPS://API.Example.com/v1/report",
        description: "Monthly report",
      }),
    );
    expect(p.payload_schema).toBe(X402_PAYMENT_PAYLOAD_SCHEMA);
    expect(p.payload).toEqual({
      wallet: "0x" + "abcdef".repeat(6) + "1234",
      network: BASE,
      asset: USDC,
      pay_to: PAY_TO,
      amount: "1250000",
      resource: "https://api.example.com/v1/report",
      description: "Monthly report",
    });
    expect(p.target).toEqual({
      host: "api.example.com",
      url: "https://api.example.com/v1/report",
    });
  });

  it("two spellings of one payment are one payload; a changed amount or recipient is another", () => {
    const a = x402PaymentAdapter.prepare(payload());
    const upper = x402PaymentAdapter.prepare(
      payload({ wallet: WALLET, asset: USDC.toUpperCase().replace("0X", "0x") }),
    );
    expect(JSON.stringify(upper)).toBe(JSON.stringify(a));
    expect(JSON.stringify(x402PaymentAdapter.prepare(payload({ amount: "1250001" })))).not.toBe(
      JSON.stringify(a),
    );
    expect(
      JSON.stringify(
        x402PaymentAdapter.prepare(
          payload({ pay_to: "0x3333333333333333333333333333333333333333" }),
        ),
      ),
    ).not.toBe(JSON.stringify(a));
  });

  it("the closed list: USDC on Base and on Base Sepolia, nothing else", () => {
    expect(codeOf(payload({ network: SEPOLIA, asset: USDC_SEPOLIA }))).toBe("ok");
    expect(codeOf(payload({ network: "eip155:1" }))).toBe("unknown_network");
    expect(codeOf(payload({ network: "base" }))).toBe("unknown_network");
    // Base's USDC is not an asset of Base Sepolia, and the reverse.
    expect(codeOf(payload({ network: SEPOLIA }))).toBe("unknown_asset");
    expect(codeOf(payload({ asset: USDC_SEPOLIA }))).toBe("unknown_asset");
    expect(codeOf(payload({ asset: PAY_TO }))).toBe("unknown_asset");
    expect(x402AssetOf(BASE, USDC)).toEqual({ symbol: "USDC", decimals: 6, testnet: false });
    expect(x402AssetOf(SEPOLIA, USDC_SEPOLIA)?.testnet).toBe(true);
    // USDC of a chain the registry knows but version 1 does not take.
    expect(
      x402AssetOf(
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      ),
    ).toBeNull();
    expect(x402AssetOf(BASE, USDC_SEPOLIA)).toBeNull();
    expect(x402AssetOf("__proto__", "toString")).toBeNull();
    expect(X402_NETWORKS).toEqual([BASE, SEPOLIA]);
  });

  it("refuses each malformed field with its closed code", () => {
    const cases: [Record<string, Json>, string][] = [
      [payload({ extra: 1 }), "unknown_field"],
      [payload({ wallet: "1111111111111111111111111111111111111111" }), "invalid_wallet"],
      [payload({ wallet: WALLET + "0" }), "invalid_wallet"],
      [payload({ wallet: "0x" + "g".repeat(40) }), "invalid_wallet"],
      [payload({ wallet: 5 }), "invalid_wallet"],
      [payload({ pay_to: "0x" + "0".repeat(39) }), "invalid_pay_to"],
      // The zero address burns the money: never a recipient.
      [payload({ pay_to: "0x" + "0".repeat(40) }), "invalid_pay_to"],
      [payload({ pay_to: WALLET }), "invalid_pay_to"],
      [payload({ pay_to: WALLET.toUpperCase().replace("0X", "0x") }), "invalid_pay_to"],
      [payload({ amount: "0" }), "invalid_amount"],
      [payload({ amount: "01" }), "invalid_amount"],
      [payload({ amount: 1250000 }), "invalid_amount"],
      [payload({ amount: "1.5" }), "invalid_amount"],
      [payload({ amount: (2n ** 256n).toString() }), "invalid_amount"],
      [payload({ resource: "http://api.example.com/x" }), "invalid_resource"],
      // A query is accepted since ADR-009 §2.3a (kept as a hash); a bare "?" is still refused.
      [payload({ resource: "https://api.example.com/x?" }), "invalid_resource"],
      [payload({ resource: "https://user:pw@api.example.com/x" }), "invalid_resource"],
      [payload({ resource: "https://api.example.com/x#f" }), "invalid_resource"],
      [payload({ description: "" }), "invalid_description"],
      [payload({ description: "x".repeat(201) }), "invalid_description"],
      [payload({ description: "line\nbreak" }), "invalid_description"],
      [payload({ description: 7 }), "invalid_description"],
    ];
    for (const [p, code] of cases) expect(codeOf(p), JSON.stringify(p)).toBe(code);
    for (const k of ["wallet", "network", "asset", "pay_to", "amount", "resource"]) {
      const p = Object.fromEntries(Object.entries(payload()).filter(([key]) => key !== k));
      expect(codeOf(p), k).toBe("missing_field");
    }
    expect(codeOf(payload({ description: "é".repeat(200) }))).toBe("ok");
    const seen = new Set(cases.map(([, c]) => c));
    seen.add("missing_field").add("unknown_network").add("unknown_asset");
    expect([...seen].sort()).toEqual([...X402_PAYMENT_ERROR_CODES].sort());
  });

  it("the estimate is the customer's stated cost of the call, never the payment", () => {
    const prepared = x402PaymentAdapter.prepare(payload());
    const stated = {
      state: "known",
      amount_micros: "0",
      currency: "USD",
      basis: "customer_estimate",
    } as const;
    expect(x402PaymentAdapter.estimate(prepared, stated)).toEqual({
      state: "known",
      amount_micros: "0",
      currency: "USD",
      basis: "customer_estimate",
    });
    expect(() => x402PaymentAdapter.estimate(prepared, null)).toThrow(SnapshotError);
  });
});
