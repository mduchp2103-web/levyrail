// ADR-037 §3 and §6 test 1: the public page of an action verified by a connector read matches its
// signed payload, so the SDK answers it as a match, never `payload_mismatch`. The page shows the
// provider's own host and the execution status beside its close time: compareReceipt compares
// both whenever they are shown.
import { describe, expect, it } from "vitest";
import { compareReceipt, verifyReceiptSignatures } from "../src/index.js";
import type { SignedReceiptPayload } from "../src/receipt/payload.js";

const T = "2026-12-23T14:00:00.000Z";
const payload: SignedReceiptPayload = {
  iss: "https://api.levyrail.com",
  schema: "levyrail.signed_receipt.v1",
  action_id: "01a2a37d-393d-7fd1-b564-da73982c6658",
  receipt_version: 1,
  type: "notion.update_page",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "api.notion.com" },
  execution: { status: "SUCCEEDED", closed_at: T },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "connector_read", result: "pass", checked_at: T }],
  },
};
const page = {
  schema: "levyrail.public_receipt.v1",
  action_id: payload.action_id,
  type: "notion.update_page",
  provider: "notion",
  snapshot: { hash: "a".repeat(64) },
  target: { host: "api.notion.com" },
  execution: { status: "SUCCEEDED", closed_at: T },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "connector_read", result: "pass", checked_at: T }],
  },
};

describe("a connector receipt's public page (ADR-037)", () => {
  it("matches its signed payload", () => {
    expect(compareReceipt(payload, page)).toEqual({ result: "match" });
  });

  it("would be a mismatch without the provider's host or the execution status", () => {
    const noTarget = Object.fromEntries(Object.entries(page).filter(([k]) => k !== "target"));
    expect(compareReceipt(payload, noTarget)).toEqual({
      result: "payload_mismatch",
      fields: ["target.host"],
    });
    expect(compareReceipt(payload, { ...page, execution: { closed_at: T } })).toEqual({
      result: "payload_mismatch",
      fields: ["execution.status"],
    });
  });
});

describe("host_private (ADR-037 §4)", () => {
  it("is unsigned, never older_version_signed: it always comes with no signature", async () => {
    const shop = {
      ...page,
      type: "shopify.refund_order",
      provider: "shopify",
      signatures: [],
      unsigned_reason: "host_private",
    };
    expect(await verifyReceiptSignatures(shop, { keys: [] })).toEqual({
      result: "unsigned",
      receipt_version: null,
      unsigned_reason: "host_private",
    });
  });
});
