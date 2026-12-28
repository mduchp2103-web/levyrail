// R6PY-1 (Fable audit round 6, high; the TypeScript side): a public page that leaves out
// `provider`, `evidence_level`, `verification.status` and `execution` and shows only a passing
// check must never match a payload whose signed verification is not VERIFIED (ADR-018 §6, amended
// for R6PY-1). An honest page over a signed VERIFIED still matches without a status.
import { describe, expect, it } from "vitest";
import { compareReceipt } from "../src/index.js";
import type { SignedReceiptPayload } from "../src/receipt/payload.js";

const T = "2026-12-23T14:00:00.000Z";
const signed = (
  status: SignedReceiptPayload["verification"]["status"],
  type: string,
  org: "a" | "b",
): SignedReceiptPayload => ({
  iss: "https://api.levyrail.com",
  schema: "levyrail.signed_receipt.v1",
  action_id:
    org === "a" ? "01a2a37d-393d-7fd1-b564-da73982c6658" : "01a2a37d-393d-7fd1-b564-da73982c6659",
  receipt_version: 1,
  type,
  snapshot: { hash: (org === "a" ? "a" : "b").repeat(64) },
  ...(type === "http.request" ? {} : { target: { host: "api.notion.com" } }),
  execution: { status: "SUCCEEDED", closed_at: T },
  verification: {
    status,
    evidence_level: status === "VERIFIED" ? "verified" : null,
    checks: [
      { check: "connector_read", result: "pass", checked_at: T },
      { check: "connector_read", result: "fail", checked_at: T },
    ],
  },
});
// What is left after `provider`, the level, the status and `execution` are dropped.
const stripped = (p: SignedReceiptPayload) => ({
  schema: "levyrail.public_receipt.v1",
  action_id: p.action_id,
  type: p.type,
  snapshot: { hash: p.snapshot.hash },
  ...(p.target === undefined ? {} : { target: { host: p.target.host } }),
  verification: { checks: [{ check: "connector_read", result: "pass", checked_at: T }] },
});

describe("R6PY-1: a page that hides the status cannot cover a signed status that is not VERIFIED", () => {
  for (const org of ["a", "b"] as const)
    for (const type of ["notion.update_page", "http.request"])
      for (const status of ["FAILED", "UNKNOWN", "NOT_CHECKED"] as const)
        it(`org ${org}, ${type}, signed ${status}: payload_mismatch on verification.status`, () => {
          const p = signed(status, type, org);
          const r = compareReceipt(p, stripped(p));
          expect(r.result).toBe("payload_mismatch");
          expect(r.result === "payload_mismatch" && r.fields).toContain("verification.status");
        });

  it("a page that shows the bad status honestly is still compared field by field", () => {
    const p = signed("FAILED", "http.request", "a");
    const page = {
      ...stripped(p),
      verification: { ...stripped(p).verification, status: "FAILED" },
    };
    expect(compareReceipt(p, page)).toEqual({ result: "match" });
  });

  it("an honest page over a signed VERIFIED still matches with no status shown", () => {
    for (const org of ["a", "b"] as const) {
      const p = signed("VERIFIED", "http.request", org);
      expect(compareReceipt(p, stripped(p))).toEqual({ result: "match" });
    }
  });
});
