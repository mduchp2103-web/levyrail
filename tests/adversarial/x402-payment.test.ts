import { expect, it } from "vitest";
import {
  ATOMIC_MAX,
  formatAtomic,
  parseAtomicAmount,
  x402PaymentAdapter,
} from "../../packages/x402-payment/src/index.js";

const payload = {
  wallet: "0x1111111111111111111111111111111111111111",
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  pay_to: "0x2222222222222222222222222222222222222222",
  resource: "https://api.example.test/report",
};

it("accepts a zero atomic limit and preserves the exact ordering and sum of adjacent 256-bit amounts", () => {
  expect(parseAtomicAmount("0")).toBe(0n);
  const a = parseAtomicAmount(String(ATOMIC_MAX - 1n));
  const b = parseAtomicAmount(String(ATOMIC_MAX));
  if (a === null || b === null) throw new Error("uint256 boundary must parse");
  expect(a < b).toBe(true);
  expect(a + 1n).toBe(b);
  expect(b + 1n).toBe(2n ** 256n);
  expect(parseAtomicAmount(String(b + 1n))).toBeNull();
  expect(x402PaymentAdapter.prepare({ ...payload, amount: String(b) }).payload.amount).toBe(
    String(b),
  );
  expect(formatAtomic(9_007_199_254_740_993n, 6)).toBe("9007199254.740993");
});

it("refuses zero payments and malformed amounts without rounding", () => {
  const overflow = String(ATOMIC_MAX + 1n);
  for (const amount of ["0", "-1", "1.0000001", "1e9", "010", "abc", 1.01, overflow]) {
    if (amount !== "0") expect(parseAtomicAmount(amount)).toBeNull();
    expect(() => x402PaymentAdapter.prepare({ ...payload, amount })).toThrow(
      expect.objectContaining({ code: "invalid_amount" }),
    );
  }
});
