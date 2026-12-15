import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { unsignedVerdict } from "../src/SignatureNote.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * The receipt page shows "not signed" from the receipt's own fields (spec §6.6d, ADR-018 §7):
 * `signatures: []` with the case `unsigned_reason` names, a neutral label, never an error. Absent
 * fields (signing not on production yet) and present signatures (only a verifier may call those
 * signed) show no signature line. Two orgs, each reading its own receipt.
 */
afterEach(cleanup);

const CASES = [
  ["sandbox", "Sandbox actions are not signed"],
  ["held_for_review", "Not signed: held for review by Levyrail"],
  ["before_signing_started", "Not signed: issued before receipt signing started"],
  ["not_signed_yet", "Not signed yet"],
  ["a_reason_added_later", "Not signed"],
  [null, "Not signed"],
] as const;

const SIGNATURE = {
  receipt_version: 1,
  kid: "lr-202612-21fe31df",
  jws: "eyJhbGciOiJFZERTQSJ9.eyJhIjoxfQ.c2ln",
  signed_at: "2026-12-16T14:00:01.250Z",
};

function show(org: string, id: string, change: (r: ActionReceipt) => ActionReceipt) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  render(
    <ReceiptPage
      api={{ getActionReceipt: async (asked) => change(await fake.getActionReceipt(asked)) }}
      id={id}
    />,
  );
}
const note = () => screen.queryByRole("group", { name: "Signature" });

describe.each([
  ["org A", ORG_A, ACTION_A1],
  ["org B", ORG_B, ACTION_B1],
])("receipt signature line, %s", (_name, org, id) => {
  it.each(CASES)("signatures [] with %s: %s, neutral", async (reason, text) => {
    show(org, id, (r) => ({ ...r, signatures: [], unsigned_reason: reason }));
    await screen.findByRole("region", { name: "Execution" });
    expect(note()?.textContent).toBe(text);
    expect(note()?.getAttribute("data-tone")).toBe("neutral");
    expect(screen.queryByText(/signed by Levyrail/i)).toBeNull();
  });

  it("no signatures field: the receipt looks as before, with no signature line", async () => {
    show(org, id, (r) => {
      const copy = { ...r };
      delete copy.signatures;
      delete copy.unsigned_reason;
      return copy;
    });
    await screen.findByRole("region", { name: "Execution" });
    expect(note()).toBeNull();
  });

  it.each([null, "not_signed_yet"])(
    "signatures present (unsigned_reason %s): no line until a verifier checks them",
    async (reason) => {
      show(org, id, (r) => ({ ...r, signatures: [SIGNATURE], unsigned_reason: reason }));
      await screen.findByRole("region", { name: "Execution" });
      expect(note()).toBeNull();
      expect(screen.queryByText(/signed/i)).toBeNull();
    },
  );
});

describe("unsignedVerdict", () => {
  it("maps each documented reason and calls any other one plain 'not signed'", () => {
    expect(unsignedVerdict([], "sandbox")).toEqual({ kind: "unsigned", reason: "sandbox" });
    expect(unsignedVerdict([], "held_for_review")).toEqual({ kind: "unsigned", reason: "held" });
    expect(unsignedVerdict([], "before_signing_started")).toEqual({
      kind: "unsigned",
      reason: "before_signing",
    });
    expect(unsignedVerdict([], "not_signed_yet")).toEqual({ kind: "unsigned", reason: "not_yet" });
    expect(unsignedVerdict([], "toString")).toEqual({ kind: "unsigned", reason: "other" });
    expect(unsignedVerdict([], undefined)).toEqual({ kind: "unsigned", reason: "other" });
    expect(unsignedVerdict(undefined, "sandbox")).toBeNull();
    expect(unsignedVerdict([SIGNATURE], null)).toBeNull();
  });
});
