import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  genericJsonConnector as json,
  parseTimestamp,
  payloadHash,
} from "../src/index.js";
import { batch, sale } from "./helpers.js";

describe("canonical JSON and payload_hash", () => {
  it("sorts keys at every level and writes bigints as strings", () => {
    expect(canonicalJson({ b: 1, a: { d: [2n, null], c: "x" } })).toBe(
      '{"a":{"c":"x","d":["2",null]},"b":1}',
    );
    expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }));
    expect(payloadHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
  it("refuses numbers that are not safe integers", () => {
    expect(() => canonicalJson({ a: 0.1 })).toThrow(RangeError);
    expect(() => canonicalJson(2 ** 53)).toThrow(RangeError);
  });
});

describe("parseTimestamp", () => {
  it.each([
    ["2027-03-04T10:15:00Z", "2027-03-04T10:15:00.000Z"],
    ["2027-03-04T10:15:00.123+05:30", "2027-03-04T04:45:00.123Z"],
    ["2027-01-01T00:30:00-01:00", "2027-01-01T01:30:00.000Z"],
    ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00.000Z"],
  ])("%s -> %s", (input, utc) => {
    expect(parseTimestamp(input)?.toISOString()).toBe(utc);
  });
  it.each([
    "2027-03-04T10:15:00",
    "2027-03-04 10:15:00Z",
    "2027-03-04",
    "2027-02-29T00:00:00Z",
    "2027-03-04T24:00:00Z",
    "2027-03-04T10:15:00.1234Z",
    "2027-03-04T10:15:00+2400",
  ])("refuses %s", (input) => {
    expect(parseTimestamp(input)).toBeUndefined();
  });
});

describe("generic JSON batch", () => {
  it("requires the schema version and no other top-level field", () => {
    expect(() => json.parse({ transactions: [] })).toThrow(
      /"schema" must be "levyrail.generic.v1"/,
    );
    expect(() => json.parse({ schema: "levyrail.generic.v2", transactions: [] })).toThrow(/schema/);
    expect(() => json.parse({ ...batch(), extra: 1 })).toThrow(/unknown field "extra"/);
    expect(() => json.parse("{not json")).toThrow(/not valid JSON/);
    expect(json.parse(batch(sale("a"), sale("b"))).map((r) => r.index)).toEqual([0, 1]);
  });
  it("collects every problem of a transaction at once", () => {
    const [raw] = json.parse(
      batch(sale("x", { amount: 1, kind: "gift", occurred_at: "yesterday" })),
    );
    if (raw === undefined) throw new Error("no raw");
    const n = json.normalize(raw);
    expect("invalid" in n && n.reasons).toEqual([
      "kind: must be one of sale, refund, chargeback",
      "occurred_at: must be an RFC 3339 timestamp with a time zone (Z or ±hh:mm), at most ms",
      'amount: must be a string (e.g. "0.020000"), never a JSON number',
    ]);
  });
  it("declares what it provides", () => {
    expect(json.capabilities().evidenceKinds).toContain("ip_country");
    expect(json.rail).toBe("generic");
  });
});
