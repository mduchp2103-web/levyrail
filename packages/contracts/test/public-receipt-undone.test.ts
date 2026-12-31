import { describe, expect, it } from "vitest";
import { PublicReceiptV1 } from "../src/api/auth.js";

// ADR-020 §13 A6 (R4-4, F14-19): a public receipt may carry an unsigned `undone`, `null` or the
// time a Levyrail undo of it was verified, and nothing else of the undo. Absent until served.
const AT = "2026-12-24T23:00:00.000Z";
const receipt = (extra: Record<string, unknown> = {}) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: "0a1b2c3d-0000-4000-8000-0000000000a1",
  type: "stripe.refund",
  provider: "stripe",
  target: { host: "api.stripe.com" },
  snapshot: { hash: "a".repeat(64) },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "connector_read", result: "pass", checked_at: AT }],
  },
  ...extra,
});

describe("PublicReceiptV1.undone (ADR-020 §13 A6)", () => {
  it("is absent before the projection serves it", () => {
    expect(PublicReceiptV1.safeParse(receipt()).success).toBe(true);
  });
  it("is null when no undo of the receipt is verified", () => {
    expect(PublicReceiptV1.safeParse(receipt({ undone: null })).success).toBe(true);
  });
  it("is the time of the verified undo", () => {
    expect(PublicReceiptV1.safeParse(receipt({ undone: { at: AT } })).success).toBe(true);
  });
  it.each([
    ["the undo's id", { at: AT, action_id: "0a1b2c3d-0000-4000-8000-0000000000a2" }],
    ["a person", { at: AT, by: "someone" }],
    ["a reason", { at: AT, reason: "wrong price" }],
    ["a target", { at: AT, target: { host: "x.example" } }],
  ])("names no %s", (_w, undone) => {
    expect(PublicReceiptV1.safeParse(receipt({ undone })).success).toBe(false);
  });
  it("needs a time in RFC 3339", () => {
    expect(PublicReceiptV1.safeParse(receipt({ undone: {} })).success).toBe(false);
    expect(PublicReceiptV1.safeParse(receipt({ undone: { at: "29/12/2026" } })).success).toBe(
      false,
    );
    expect(PublicReceiptV1.safeParse(receipt({ undone: true })).success).toBe(false);
    expect(
      PublicReceiptV1.safeParse(receipt({ undone: { at: "2026-12-24T23:00:00+01:00" } })).success,
    ).toBe(false);
  });
});

describe("PublicReceiptV1.undone is generic (ADR-020 §13 item 2)", () => {
  it("a host_private connector receipt may carry it", () => {
    const hostPrivate = receipt({
      type: "shopify.product_update",
      provider: "shopify",
      target: undefined,
      signatures: [],
      unsigned_reason: "host_private",
      undone: { at: AT },
    });
    expect(PublicReceiptV1.safeParse(hostPrivate).success).toBe(true);
  });
});
