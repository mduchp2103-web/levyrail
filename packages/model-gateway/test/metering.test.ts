// LEV-004a-1b: exact metering (hard rule 1, ADR-004a §7) — never rounded; the cap is the only
// rounded value, and it covers the exact metered cost of every accepted request.
import { compare, rational } from "@levyrail/money";
import { describe, expect, it } from "vitest";
import {
  HAIKU_5_5_LIMITS,
  HAIKU_5_5_V1,
  meteredMicros,
  reservationCapMicros,
} from "../src/index.js";

describe("metered cost", () => {
  it("metered cost is exact (never rounded) and follows the actual prompt tier", () => {
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 1_000, outputTokens: 2_000 })).toEqual(
      rational(1_100n),
    );
    // 100 001 tokens at 0.50 USD/MTok = 50 000.5 micro-USD, kept exactly.
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 100_001, outputTokens: 0 })).toEqual(
      rational(100_001n, 2n),
    );
    // One token at 0.10 USD/MTok = 1/10 micro-USD: a fractional micro-unit, not rounded to 1.
    expect(meteredMicros(HAIKU_5_5_V1, { inputTokens: 1, outputTokens: 0 })).toEqual(
      rational(1n, 10n),
    );
  });
  it("the rounded-up cap covers the exact metered cost of every accepted request", () => {
    const cap = rational(reservationCapMicros(HAIKU_5_5_V1, HAIKU_5_5_LIMITS, 4_000));
    for (const input of [0, 1, 99_999, 100_000, 100_001, 500_000, 1_000_000])
      for (const output of [0, 1, 3_999, 4_000])
        expect(
          compare(meteredMicros(HAIKU_5_5_V1, { inputTokens: input, outputTokens: output }), cap),
        ).toBeLessThanOrEqual(0);
  });
});
