// C1's confirmation of §4 before the freeze (#278, B1): the money of a request is what the core
// takes: canonical, and at most 2^63 - 1, so a client reads `400 validation_failed` at the door and
// not another code from the core. A threshold of a policy keeps 30 digits.
import {
  PolicyDocument,
  ProposeGenericActionRequest,
  ReportResultRequest,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const T = "2026-12-10T10:00:00Z";
const MAX = "9223372036854775807";
const propose = (amount_micros: string) => ({
  type: "http.request",
  payload: { url: "https://api.example.com/v1/orders", method: "POST" },
  estimate: { amount_micros, currency: "USD" },
  expires_at: T,
});
const report = (amount_micros: string) => ({
  execution_token: "lrx1.k1.t1.1796000000.mac",
  outcome: "succeeded",
  external_action_id: "order-42",
  cost: {
    state: "reported",
    items: [{ provider_id: "stripe", provider_request_id: "req_1", amount_micros }],
  },
});
const parses = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;

describe("money in a request", () => {
  it("accepts up to 9223372036854775807 and refuses one more, in an estimate", () => {
    expect(parses(ProposeGenericActionRequest, propose(MAX))).toBe(true);
    expect(parses(ProposeGenericActionRequest, propose("9223372036854775808"))).toBe(false);
    expect(parses(ProposeGenericActionRequest, propose("99999999999999999999"))).toBe(false);
  });

  it("refuses what is not a number without throwing (the bound reads digits only)", () => {
    for (const bad of ["1e3", "0x10", "-1", "1.5", " 1", "", "９"])
      expect(() => ReportResultRequest.safeParse(report(bad)), bad).not.toThrow();
    for (const bad of ["1e3", "0x10", "-1", "1.5", " 1", "", "９"])
      expect(parses(ReportResultRequest, report(bad)), bad).toBe(false);
  });

  it("is the same in the cost a customer reports", () => {
    expect(parses(ReportResultRequest, report(MAX))).toBe(true);
    expect(parses(ReportResultRequest, report("9223372036854775808"))).toBe(false);
  });

  it("keeps the 30 digits of a policy threshold", () => {
    const doc = (lte_micros: string) => ({
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [
        {
          id: "cheap",
          effect: "ALLOW",
          when: { action_type: ["http.request"], estimated_cost: { currency: "USD", lte_micros } },
        },
      ],
    });
    expect(parses(PolicyDocument, doc("9".repeat(30)))).toBe(true);
    expect(parses(PolicyDocument, doc("9".repeat(31)))).toBe(false);
  });
});
