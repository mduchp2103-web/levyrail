import { describe, expect, it } from "vitest";
import { EuB2cDestinationElection, QuotePolicy } from "../src/index.js";

describe("eu_b2c_destination_election", () => {
  it("accepts an election with its start, and no election", () => {
    expect(
      EuB2cDestinationElection.safeParse({ elected: true, from: "2026-01-01T00:00:00Z" }).success,
    ).toBe(true);
    expect(EuB2cDestinationElection.safeParse({ elected: false, from: null }).success).toBe(true);
  });
  it.each([
    ["elected without a start", { elected: true, from: null }],
    ["a start without an election", { elected: false, from: "2026-01-01T00:00:00Z" }],
    ["a date without time zone", { elected: true, from: "2026-01-01T00:00:00" }],
    ["an unknown field", { elected: true, from: "2026-01-01T00:00:00Z", years: 2 }],
  ])("refuses %s", (_n, v) => {
    expect(EuB2cDestinationElection.safeParse(v).success).toBe(false);
  });
});

describe("quote_policy", () => {
  const ok = {
    use_policy: "single_use",
    max_uses: null,
    ttl_seconds: 300,
    price_includes_tax: false,
    accepts_tax_profile: true,
  };
  it("accepts single and multi use", () => {
    expect(QuotePolicy.safeParse(ok).success).toBe(true);
    expect(QuotePolicy.safeParse({ ...ok, use_policy: "multi_use", max_uses: 5 }).success).toBe(
      true,
    );
  });
  it.each([
    ["multi_use without max_uses", { ...ok, use_policy: "multi_use", max_uses: null }],
    ["single_use with max_uses", { ...ok, max_uses: 3 }],
    ["max_uses below 2", { ...ok, use_policy: "multi_use", max_uses: 1 }],
    ["a zero TTL", { ...ok, ttl_seconds: 0 }],
    ["a TTL over one hour", { ...ok, ttl_seconds: 3601 }],
    ["a TTL as a string", { ...ok, ttl_seconds: "300" }],
    ["an unknown field", { ...ok, fail_open: true }],
  ])("refuses %s", (_n, v) => {
    expect(QuotePolicy.safeParse(v).success).toBe(false);
  });
});
