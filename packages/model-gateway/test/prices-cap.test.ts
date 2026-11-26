// LEV-004a-1: versioned prices, model limits and the cost cap (bigint only, rounded up).
import { describe, expect, it } from "vitest";
import {
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  type PriceVersion,
  assertPriceVersion,
  costCapMicros,
  meteredMicros,
  reservationCapMicros,
  tierFor,
} from "../src/index.js";

describe("price tiers", () => {
  it("the 100K boundary: ≤ 100 000 is the low tier, above is the high tier; unknown is high", () => {
    expect(tierFor(HAIKU_5_5_V1, 100_000).inputMicrosPerMTok).toBe(100_000n);
    expect(tierFor(HAIKU_5_5_V1, 100_001).inputMicrosPerMTok).toBe(500_000n);
    expect(tierFor(HAIKU_5_5_V1, undefined).outputMicrosPerMTok).toBe(2_500_000n);
  });

  it("malformed versions are refused (same shape as the database enforces)", () => {
    const v = (tiers: PriceVersion["tiers"]): PriceVersion => ({ ...HAIKU_5_5_V1, tiers });
    const t = (b: number | null, i: bigint, o: bigint) => ({
      maxPromptTokens: b,
      inputMicrosPerMTok: i,
      outputMicrosPerMTok: o,
    });
    expect(() => {
      assertPriceVersion(HAIKU_5_5_V1);
    }).not.toThrow();
    for (const bad of [
      v([]),
      v([t(10, 1n, 1n)]),
      v([t(null, 1n, 1n), t(null, 1n, 1n)]),
      v([t(10, 9n, 9n), t(null, 1n, 9n)]),
      v([t(20, 1n, 1n), t(10, 1n, 1n), t(null, 1n, 1n)]),
      v([t(0, 1n, 1n), t(null, 1n, 1n)]),
      v([t(null, -1n, 1n)]),
    ])
      expect(() => {
        assertPriceVersion(bad);
      }).toThrow();
  });
});

describe("cost cap", () => {
  it("rounds up to the micro-unit, bigint only, at the tier of the bound", () => {
    // 1 input token at 0.10 USD/MTok = 0.1 micro → 1.
    expect(costCapMicros(HAIKU_5_5_V1, 1, 0)).toBe(1n);
    // 1000 in + 4000 out, low tier: (1000×100000 + 4000×500000)/1e6 = 2100 exactly; 1001 → 2101.
    expect(costCapMicros(HAIKU_5_5_V1, 1_000, 4_000)).toBe(2_100n);
    expect(costCapMicros(HAIKU_5_5_V1, 1_001, 4_000)).toBe(2_101n);
    // A bound above 100K prices the whole request at the high tier.
    expect(costCapMicros(HAIKU_5_5_V1, 100_001, 0)).toBe(50_001n);
    expect(typeof costCapMicros(HAIKU_5_5_V1, 10, 10)).toBe("bigint");
    expect(() => costCapMicros(HAIKU_5_5_V1, -1, 0)).toThrow();
    expect(() => costCapMicros(HAIKU_5_5_V1, 1.5, 0)).toThrow();
  });

  it("the reservation cap covers every request the API accepts: the context window at the high tier", () => {
    // 1 000 000 × 0.50 + 4 000 × 2.50 USD/MTok = 500 000 + 10 000 micro-USD.
    expect(reservationCapMicros(HAIKU_5_5_V1, HAIKU_5_5_LIMITS, 4_000)).toBe(510_000n);
    // Any accepted request (input ≤ context window) costs at most the cap, whatever the estimate.
    const cap = reservationCapMicros(HAIKU_5_5_V1, HAIKU_5_5_LIMITS, 4_000);
    for (const input of [0, 1, 99_999, 100_000, 100_001, 500_000, 1_000_000])
      for (const output of [0, 1, 3_999, 4_000])
        expect(
          meteredMicros(HAIKU_5_5_V1, { inputTokens: input, outputTokens: output }),
        ).toBeLessThanOrEqual(cap);
    expect(() => reservationCapMicros(HAIKU_5_5_V1, HAIKU_5_5_LIMITS, 128_001)).toThrow();
    expect(() => reservationCapMicros(HAIKU_5_5_V1, HAIKU_5_5_LIMITS, 0)).toThrow();
    expect(() =>
      reservationCapMicros(HAIKU_5_5_V1, { ...HAIKU_5_5_LIMITS, model: "claude-opus-5-5" }, 1),
    ).toThrow();
  });

  it("metered cost follows the actual prompt tier and rounds up", () => {
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 1_000, outputTokens: 2_000 })).toBe(1_100n);
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 100_001, outputTokens: 0 })).toBe(50_001n);
  });
});

describe("validation (independent review of ca589d6)", () => {
  const t = (b: number | null, i: bigint, o: bigint) => ({
    maxPromptTokens: b,
    inputMicrosPerMTok: i,
    outputMicrosPerMTok: o,
  });
  it("tier bounds are positive int4 integers; versions are named, ISO currency, https source", () => {
    for (const bound of [Number.NaN, 100_000.5, 2 ** 60, 0, -5])
      expect(() => {
        assertPriceVersion({ ...HAIKU_5_5_V1, tiers: [t(bound, 1n, 1n), t(null, 1n, 1n)] });
      }).toThrow();
    for (const over of [
      { id: "" },
      { model: "" },
      { checkedBy: "" },
      { currency: "usd" },
      { sourceUrl: "http://x" },
    ])
      expect(() => {
        assertPriceVersion({ ...HAIKU_5_5_V1, ...over } as PriceVersion);
      }).toThrow();
  });

  it("tierFor refuses an unsorted table instead of picking a cheaper tier", () => {
    const unsorted = {
      ...HAIKU_5_5_V1,
      tiers: [t(200, 99n, 99n), t(100, 1n, 1n), t(null, 99n, 99n)],
    };
    expect(() => tierFor(unsorted, 150)).toThrow();
  });

  it("model limits must be positive integers: a window of 0 can never shrink the cap", () => {
    for (const over of [
      { contextWindowTokens: 0 },
      { contextWindowTokens: Number.NaN },
      { maxOutputTokens: -1 },
      { model: "" },
      { sourceUrl: "http://x" },
    ])
      expect(() =>
        reservationCapMicros(HAIKU_5_5_V1, { ...HAIKU_5_5_LIMITS, ...over }, 4_000),
      ).toThrow();
    for (const n of [Number.NaN, 1.5, Number.POSITIVE_INFINITY])
      expect(() => reservationCapMicros(HAIKU_5_5_V1, HAIKU_5_5_LIMITS, n)).toThrow();
  });
});
