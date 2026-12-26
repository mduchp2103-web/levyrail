// The evidence words of `summary.pdf` claim no more than ADR-006 A1 §7.3 allows: a passing read found
// what was declared, it did not see this action make it; and `observed` may come from a later read.
import { type PackContent, type PackOf, packFiles, packList } from "@levyrail/evidence-pack";
import { renderSummary } from "@levyrail/pack-summary";
import { expect, it } from "vitest";
import { readPdf } from "../../../packages/pack-summary/test/read-pdf.js";
import { actionSummary } from "../src/evidence-pack-summary.js";

const ID = "4f7c2a90-1b3e-4d5a-9c8e-2f6b1a0d7e31";
const AT = "2026-12-24T21:40:00.000Z";
const LINES = {
  verified:
    "Verified: Levyrail read the target itself, found what was declared, and stored the evidence",
  observed:
    "Observed: Levyrail saw a sign of the outcome (the answer to its own call, or a read of the target); not an independent check",
} as const;

const summaryOf = (level: keyof typeof LINES) => {
  const result = { result_id: "r", check: "http_check", result: "pass", checked_at: AT, evidence: { a: 1 } }; // prettier-ignore
  const verified = level === "verified";
  const receipt = {
    schema: "levyrail.receipt.v1",
    type: "http.request",
    sandbox: false,
    signatures: [],
    unsigned_reason: "not_signed_yet",
    target: { kind: "generic", host: "shop-a.example", url: "https://shop-a.example/orders" },
    snapshot: { hash: "ab".repeat(32), content: null, erased_at: null },
    authorization: { status: "AUTHORIZED", approval: null },
    execution: { status: "SUCCEEDED", closed_at: AT },
    evidence_level: level,
    verification: { status: verified ? "VERIFIED" : "NOT_CHECKED", results: verified ? [result] : [] }, // prettier-ignore
    cost: { currency: "USD", lines: [], total: { state: "pending", known_micros: "0" } },
  };
  const of: PackOf = { kind: "action", receiptId: ID, audience: "private" };
  const c: PackContent = { issuer: "https://x.example", receipt, signatures: [], keys: null, anchors: [], evidence: [], snapshots: [], confirmations: [], signaturesWithheld: false, orgErased: false, stateAsOf: AT }; // prettier-ignore
  return actionSummary(of, { ...c, facts: { publicUrl: null, confirmations: [] } }, packList(of, packFiles(of, c, true))); // prettier-ignore
};

it.each(Object.entries(LINES) as [keyof typeof LINES, string][])(
  "%s: the row and the drawn page say what was read, never that Levyrail saw the action happen",
  async (level, line) => {
    const summary = summaryOf(level);
    expect(summary.receipt.find((r) => r.label === "Evidence level")?.value).toBe(line);
    // The whole sentence is on the page, over as many lines as it needs.
    const { pages } = readPdf(await renderSummary(summary));
    expect(pages.flat().join(" ").replace(/\s+/g, " ")).toContain(line);
  },
);
