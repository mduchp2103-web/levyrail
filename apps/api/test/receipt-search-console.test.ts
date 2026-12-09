// F1b §3.2: a Search Console read in the receipt. Its four keys (two times, two counts) are
// written for Search Console evidence only; every other provider's evidence keeps the shape it had
// before they were added, and a stored value the contract does not know is never copied.
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const at = "2026-12-09T10:05:00.000Z";
const item = (result: string, evidence: unknown) =>
  verificationItem(
    { id: crypto.randomUUID(), check: "connector_read", result, evidence, addressClass: null },
    at,
  );
const stored = {
  fetched_at: at,
  provider: "search_console",
  verdict: "pass",
  object_id: `${"a".repeat(64)}@2026-12-09T10:01:05.000Z`,
  object_status: "downloaded",
  submitted_at: "2026-12-09T10:01:05.000Z",
  downloaded_at: "2026-12-09T10:03:00.000Z",
  errors_count: "0",
  warnings_count: "2",
  failed: null,
  error: null,
};

describe("a Search Console read in the receipt", () => {
  it("a pass shows the two times and the two counts, valid against the contract", () => {
    const [x] = item("pass", stored);
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toEqual({
      ...stored,
      amount_minor: null,
      currency: null,
      created_at: null,
      last_edited_time: null,
      posted_at: null,
      properties_checked: null,
      matched_by: null,
    });
  });

  it("a pending or malformed read is unknown; a count that is not a whole number is not copied", () => {
    const [pending] = item("unknown", {
      ...stored,
      verdict: "unknown",
      object_status: "pending",
      error: "pending",
    });
    expect(Result.safeParse(pending).success).toBe(true);
    expect(pending?.evidence).toMatchObject({ error: "pending", object_status: "pending" });
    const [malformed] = item("unknown", {
      ...stored,
      verdict: "unknown",
      error: "malformed",
      errors_count: "-1",
      warnings_count: "1.5",
      downloaded_at: "soon",
    });
    expect(Result.safeParse(malformed).success).toBe(true);
    expect(malformed?.evidence).toMatchObject({
      error: "malformed",
      errors_count: null,
      warnings_count: null,
    });
  });

  it("another provider's evidence never carries the Search Console keys, even if stored", () => {
    const [x] = item("pass", {
      fetched_at: at,
      provider: "stripe",
      verdict: "pass",
      object_id: "re_3Abc",
      object_status: "succeeded",
      amount_minor: "50000",
      currency: "USD",
      created_at: "2026-12-05T09:59:00.000Z",
      failed: null,
      matched_by: "reported",
      error: null,
      submitted_at: at,
      errors_count: "3",
    });
    expect(Result.safeParse(x).success).toBe(true);
    for (const key of ["submitted_at", "downloaded_at", "errors_count", "warnings_count"])
      expect(x?.evidence).not.toHaveProperty(key);
  });
});
