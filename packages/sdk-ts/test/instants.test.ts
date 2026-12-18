// instantMs against the shared vectors of tests/contract/fixtures/signed-receipts/instants.json,
// which the Python SDK's instant_ms runs too: each valid case's value was computed there with
// Python's datetime, independently of both SDKs.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { instantMs } from "../src/index.js";

const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/signed-receipts/instants.json", import.meta.url),
    "utf8",
  ),
) as { cases: { t: unknown; ms: number | null }[] };

describe("instantMs (shared vectors)", () => {
  it("has both kinds of case", () => {
    expect(cases.filter((c) => c.ms === null).length).toBeGreaterThan(20);
    expect(cases.filter((c) => c.ms !== null).length).toBeGreaterThan(10);
  });

  it.each(cases.map((c) => [JSON.stringify(c.t), c] as const))("%s", (_name, c) => {
    expect(instantMs(c.t)).toBe(c.ms);
  });
});
