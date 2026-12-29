import { describe, expect, it } from "vitest";
import { evidenceLabel } from "../src/evidence.js";

/**
 * Audit R4-3 (ADR-006 A1 item 5), C9's words: a same-host read finds the declared content, it does
 * not prove that this request made it, so "verified" no longer says "the result"; and "observed"
 * also comes from a reconcile read of the target, not only from Levyrail's own call.
 */
describe("R4-3: the evidence words claim no more than the read shows", () => {
  it("verified", () => {
    const v = evidenceLabel("verified", true);
    expect(v).toBe(
      "Verified: Levyrail read the target itself, found what was declared, and stored the evidence",
    );
    expect(v).not.toContain("the result itself");
  });

  it("observed", () => {
    const o = evidenceLabel("observed", true);
    expect(o).toBe(
      "Observed: Levyrail saw a sign of the outcome (the answer to its own call, or a read of the target); not an independent check",
    );
    expect(o).not.toMatch(/^Observed: Levyrail saw the outcome of its own call/);
  });

  it("self-reported and the guards are unchanged", () => {
    expect(evidenceLabel("self_reported", true)).toBe(
      "Self-reported by the customer: not checked by Levyrail",
    );
    expect(evidenceLabel("verified", false)).toMatch(/^Claimed, but/);
    expect(evidenceLabel(null, true)).toBe("None yet");
  });
});
