import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { receiptOutcome, type OutcomeInput } from "../src/receipt-outcome.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Web v3, the receipt (C12's receipt.html item 1): one verdict first, said with its evidence. The
 * word is round 3's (parts.tsx VERDICT); Verified only when the stored evidence holds (hard rule
 * 6); a state without a round 3 word draws no verdict rather than an invented one.
 */
afterEach(cleanup);

const pass = [{ result: "pass", evidence: { read: true } }];
const base: OutcomeInput = {
  authorization: "AUTHORIZED",
  execution: "SUCCEEDED",
  verification: "VERIFIED",
  results: pass,
  level: "verified",
  erasedAt: null,
};

describe("receiptOutcome", () => {
  it("verified only with passing stored evidence", () => {
    expect(receiptOutcome(base)?.key).toBe("verified");
    expect(receiptOutcome({ ...base, results: [] })?.key).toBe("unknown");
    expect(receiptOutcome({ ...base, results: [{ result: "pass", evidence: null }] })?.key).toBe(
      "unknown",
    );
  });

  it("observed and self-reported keep their own words", () => {
    expect(receiptOutcome({ ...base, verification: "NOT_CHECKED", level: "observed" })?.key).toBe(
      "observed",
    );
    expect(
      receiptOutcome({ ...base, verification: "NOT_CHECKED", level: "self_reported" })?.key,
    ).toBe("self_reported");
    // Succeeded with no level and no evidence: never Verified, said as unknown.
    expect(receiptOutcome({ ...base, verification: "NOT_CHECKED", level: null })?.key).toBe(
      "unknown",
    );
  });

  it("before and outside a run", () => {
    expect(
      receiptOutcome({ ...base, authorization: "PENDING", execution: "NOT_STARTED" })?.key,
    ).toBe("waiting");
    expect(
      receiptOutcome({ ...base, authorization: "REJECTED", execution: "NOT_STARTED" })?.key,
    ).toBe("rejected");
    expect(receiptOutcome({ ...base, execution: "QUEUED" })?.key).toBe("not_run");
    expect(receiptOutcome({ ...base, execution: "UNKNOWN" })?.key).toBe("unknown");
    // No round 3 word for these: nothing is drawn rather than an invented word.
    expect(receiptOutcome({ ...base, execution: "FAILED" })).toBeNull();
    expect(
      receiptOutcome({ ...base, authorization: "EXPIRED", execution: "NOT_STARTED" }),
    ).toBeNull();
  });

  it("a failed check is never headlined (C7 8109903911): no line, the axes say it", () => {
    const failed = {
      ...base,
      verification: "FAILED",
      results: [{ result: "fail", evidence: { found: "other" } }],
    };
    expect(receiptOutcome({ ...failed, level: "observed" })).toBeNull();
    expect(receiptOutcome({ ...failed, level: "self_reported" })).toBeNull();
    expect(receiptOutcome({ ...failed, level: "verified" })).toBeNull();
  });

  it("the sentence of the evidence goes with the word", () => {
    expect(receiptOutcome(base)?.sentence).toBe(
      "Levyrail read the target itself, found what was declared, and stored the evidence",
    );
    expect(
      receiptOutcome({ ...base, authorization: "PENDING", execution: "NOT_STARTED" })?.sentence,
    ).toBeNull();
  });
});

async function page(org: string, id: string, patch: Partial<ActionReceipt>) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const api = {
    getActionReceipt: async (x: string): Promise<ActionReceipt> => ({
      ...(await fake.getActionReceipt(x)),
      ...patch,
    }),
  };
  render(<ReceiptPage api={api} id={id} />);
  return screen.findByTestId("receipt-verdict");
}

describe("the receipt page draws the verdict first", () => {
  it("org A, waiting: the word, before the receipt's ids", async () => {
    const v = await page(ORG_A, ACTION_A1, {});
    expect(v.textContent).toBe("Waiting");
    const meta = document.querySelector(".receipt-meta");
    expect(meta).not.toBeNull();
    expect(v.compareDocumentPosition(meta as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("org B, its own receipt, a self-reported success", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_B);
    const r = await fake.getActionReceipt(ACTION_B1);
    const v = await page(ORG_B, ACTION_B1, {
      evidence_level: "self_reported",
      authorization: { ...r.authorization, status: "AUTHORIZED" },
      execution: { ...r.execution, status: "SUCCEEDED" },
    });
    expect(v.textContent).toBe("Self-reported by the customer: not checked by Levyrail");
  });

  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: a run whose own check failed shows no verdict line, never Observed",
    async (org, id) => {
      const fake = createFakeApi(twoOrgs());
      fake.signInAs(org);
      const r = await fake.getActionReceipt(id);
      const api = {
        getActionReceipt: async (x: string): Promise<ActionReceipt> => ({
          ...(await fake.getActionReceipt(x)),
          evidence_level: "observed",
          authorization: { ...r.authorization, status: "AUTHORIZED" },
          execution: { ...r.execution, status: "SUCCEEDED" },
          verification: { ...r.verification, status: "FAILED" },
        }),
      };
      render(<ReceiptPage api={api} id={id} />);
      await screen.findByRole("region", { name: "Verification" });
      expect(screen.queryByTestId("receipt-verdict")).toBeNull();
    },
  );

  it("the ids, hashes and signature sit in one card at the end, after the cost (item 5)", async () => {
    await page(ORG_A, ACTION_A1, {});
    const ids = screen.getByRole("region", { name: "Ids and signature" });
    expect(ids.querySelector(".receipt-meta")?.textContent).toContain(`action ${ACTION_A1}`);
    const events = screen.getByRole("region", { name: "Events" });
    expect(events.compareDocumentPosition(ids) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.body.textContent).not.toContain(ACTION_B1);
  });
});
