// The text of `summary.pdf` (docs/design/pdf/summary-pdf.md §2), where it must not say more than the
// receipt holds: hard rules 6 and 7, the withheld signatures of ADR-037 §4, and a site's receipt.
import type { ActionReceiptV1, PublicReceiptV1 } from "@levyrail/contracts/api";
import type { ListedConfirmationRow } from "@levyrail/db";
import { type PackContent, type PackOf, packFiles, packList } from "@levyrail/evidence-pack";
import { expect, it } from "vitest";
import { type SummaryFacts, actionSummary } from "../src/evidence-pack-summary.js";

const ID = "4f7c2a90-1b3e-4d5a-9c8e-2f6b1a0d7e31";
const AT = "2026-12-24T21:40:00.000Z";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const JWS = `${b64({ kid: "lr-202612-0a1b2c3d" })}.${b64({ receipt_version: 3 })}.s`;
const pass = { result_id: "r", check: "public_url", result: "pass", checked_at: AT, evidence: { a: 1 } }; // prettier-ignore
const known = (basis: string) => ({ state: "known", amount_micros: "42118", basis });
const total = { state: "known", amount_micros: "42118" };
const receipt = {
  schema: "levyrail.receipt.v1",
  type: "cms.publish_post",
  target: { kind: "cms_post", site_id: "s-1", post_id: "17", draft_version: "2", host: "nord.example" }, // prettier-ignore
  snapshot: { hash: "ab".repeat(32), content: { title: "Never in the summary" }, erased_at: null },
  authorization: { status: "AUTHORIZED", approval: { decision: "approve", approver: { display_name: "A Person" }, decided_at: AT } }, // prettier-ignore
  execution: { status: "SUCCEEDED", closed_at: AT },
  evidence_level: "verified",
  verification: { status: "VERIFIED", results: [pass] },
  cost: { currency: "USD", lines: [{ cost_status: "METERED", amount: known("provider_usage") }], total }, // prettier-ignore
};
type Over = Partial<PackContent> & { facts?: Partial<SummaryFacts>; audience?: PackOf["audience"] };
const summary = (r: object, over: Over = {}) => {
  const of: PackOf = { kind: "action", receiptId: ID, audience: over.audience ?? "private" };
  const c: PackContent = { issuer: "https://x.example", receipt: r, signatures: [JWS], keys: { keys: [] }, anchors: [], evidence: [], snapshots: [], confirmations: [], signaturesWithheld: false, stateAsOf: AT, ...over }; // prettier-ignore
  const facts = { publicUrl: null, confirmations: [], ...over.facts };
  return actionSummary(of, { ...c, facts }, packList(of, packFiles(of, c, true)));
};
const rowsOf = (r: object, over: Over = {}) =>
  Object.fromEntries(summary(r, over).receipt.map((x) => [x.label, x.value]));

it("a site's receipt: its rows, the time of its approval and never the person or the content", () => {
  expect(rowsOf(receipt)).toEqual({
    Receipt: ID,
    Target: "nord.example, site s-1, post 17, draft version 2",
    "Snapshot hash": "ab".repeat(32),
    "Evidence level": "Verified: Levyrail read the result itself and stored the evidence",
    Approved: "24 Dec 2026, 21:40 UTC",
    Executed: "24 Dec 2026, 21:40 UTC",
    Verified: "24 Dec 2026, 21:40 UTC",
    "Cost, metered (not reconciled)": "0.042118 USD",
  });
  expect(JSON.stringify(summary(receipt))).not.toMatch(/A Person|Never in the summary/);
});

it("VERIFIED without passing evidence for every check is UNKNOWN, checked and without a level (rule 6)", () => {
  const bad = [[], [pass, { ...pass, result: "fail" }], [{ ...pass, evidence: null }], [{ ...pass, evidence: {} }]]; // prettier-ignore
  for (const results of bad) {
    const r = { ...receipt, verification: { status: "VERIFIED", results } };
    expect(summary(r).status).toBe("UNKNOWN");
    const rows = rowsOf(r);
    expect(rows).not.toHaveProperty("Verified");
    expect(rows).not.toHaveProperty("Evidence level");
    expect("Checked" in rows).toBe(results.length > 0);
  }
  // nor does a level say verified of what did not run
  const failed = { ...receipt, execution: { status: "FAILED", closed_at: AT } };
  expect(rowsOf(failed)).toMatchObject({ Execution: "FAILED" });
  expect(rowsOf(failed)).not.toHaveProperty("Evidence level");
});

it("the cost is named by its basis; pending and not applicable are words, never a figure (rule 7)", () => {
  const cost = (lines: object[], t: object = total) => {
    const row = summary({ ...receipt, cost: { currency: "EUR", lines, total: t } }).receipt.at(-1);
    return `${row?.label ?? ""}: ${row?.value ?? ""}`;
  };
  const reconciled = { cost_status: "RECONCILED", amount: known("provider_billing") };
  const metered = { cost_status: "METERED", amount: known("provider_usage") };
  const na = { cost_status: "NOT_APPLICABLE", amount: { state: "not_applicable", note: "x" } };
  expect(cost([reconciled, na])).toBe("Cost, reconciled: 0.042118 EUR");
  expect(cost([reconciled, metered])).toBe("Cost, metered (not reconciled): 0.042118 EUR");
  expect(cost([{ ...metered, amount: known("customer_reported") }])).toBe(
    "Cost, metered (not reconciled): 0.042118 EUR (self-reported by the customer)",
  );
  expect(cost([na], { state: "known", amount_micros: "0" })).toBe("Cost: Not applicable");
  expect(cost([metered], { state: "pending", known_micros: "0" })).toBe("Cost: Pending");
  // no float on the way: more digits than a JS number holds
  expect(cost([metered], { state: "known", amount_micros: "9007199254740993000001" })).toBe("Cost, metered (not reconciled): 9007199254740993.000001 EUR"); // prettier-ignore
});

it("unsigned and withheld are said as such; a withheld confirmation shows its party, time and state only", () => {
  const c: ListedConfirmationRow = { id: ID, receiptVersion: 2, as: "client", withdraws: null, confirmedAt: new Date(AT), addressChangedSinceConfirmation: false, state: "active", signatures: [] }; // prettier-ignore
  expect(summary(receipt, { signatures: [] }).signature).toEqual([{ text: "Not signed" }]);
  const pub = { schema: "levyrail.public_receipt.v1", type: "http.request", snapshot: { hash: "ab".repeat(32) }, verification: { checks: [pass] } } satisfies object as unknown as PublicReceiptV1; // prettier-ignore
  const s = summary(pub, { audience: "public", signatures: [], keys: null, signaturesWithheld: true, facts: { confirmations: [c] } }); // prettier-ignore
  expect(s.signature).toEqual([{ text: "Signatures withheld from this pack" }]);
  expect(s.confirmations[1]?.lines).toEqual([
    "Confirmed through a link sent to the address the agency registered for the client, 24 Dec 2026, 21:40 UTC.",
  ]);
  expect(s.receipt.map((r) => r.label)).toEqual(["Receipt", "Snapshot hash", "Verified"]);
  expect(s.proof).toBe("The proof is in the signed files of this pack, checked with an open verifier: the signed list of files."); // prettier-ignore
});

it("a rejected action that never ran says so", () => {
  const { approval } = receipt.authorization;
  const r = { ...receipt, authorization: { status: "DENIED", approval: { ...approval, decision: "reject" } }, execution: { status: "NOT_STARTED", closed_at: AT }, evidence_level: null, verification: { status: "NOT_CHECKED", results: [] } } satisfies object as unknown as ActionReceiptV1; // prettier-ignore
  expect(rowsOf(r)).toMatchObject({ Rejected: "24 Dec 2026, 21:40 UTC", Execution: "NOT_STARTED" });
  expect(rowsOf(r)).not.toHaveProperty("Checked");
  expect(summary(r).status).toBe("NOT_CHECKED");
});
