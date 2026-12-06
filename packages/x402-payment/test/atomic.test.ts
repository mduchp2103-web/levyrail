import { describe, expect, it } from "vitest";
import { ATOMIC_MAX, formatAtomic, parseAtomicAmount } from "../src/index.js";

describe("AtomicAmount (ADR-009 §2.2)", () => {
  it("is a decimal string of an unsigned 256-bit integer, and nothing else", () => {
    expect(parseAtomicAmount("0")).toBe(0n);
    expect(parseAtomicAmount("1250000")).toBe(1_250_000n);
    expect(parseAtomicAmount((2n ** 256n - 1n).toString())).toBe(ATOMIC_MAX);
    for (const bad of [
      (2n ** 256n).toString(), // one above the largest
      "9".repeat(78), // 78 digits but above 2^256 - 1
      "01",
      "-1",
      "+1",
      "1.0",
      "1e6",
      " 1",
      "1 ",
      "",
      "0x10",
      "١٢٣",
      1250000,
      1250000n,
      null,
      undefined,
      {},
      ["1"],
    ])
      // prettier-ignore
      expect(parseAtomicAmount(bad), typeof bad).toBeNull();
  });

  it("is shown in the asset's decimals as an exact string, never rounded", () => {
    expect(formatAtomic(1_250_000n, 6)).toBe("1.25");
    expect(formatAtomic(1n, 6)).toBe("0.000001");
    expect(formatAtomic(1_000_000n, 6)).toBe("1");
    expect(formatAtomic(0n, 6)).toBe("0");
    expect(formatAtomic(123n, 0)).toBe("123");
    expect(formatAtomic(1_000_000_000_000_000_001n, 18)).toBe("1.000000000000000001");
    // Far beyond a double: every digit is kept.
    expect(formatAtomic(ATOMIC_MAX, 6)).toBe(
      "115792089237316195423570985008687907853269984665640564039457584007913129.639935",
    );
  });

  it("refuses a negative amount and decimals outside 0..36", () => {
    expect(() => formatAtomic(-1n, 6)).toThrow(RangeError);
    expect(() => formatAtomic(1n, -1)).toThrow(RangeError);
    expect(() => formatAtomic(1n, 37)).toThrow(RangeError);
    expect(() => formatAtomic(1n, 1.5)).toThrow(RangeError);
  });
});
