// ADR-011c: the provider `woocommerce` and the error `clock_skew` are copied to the receipt as stored, not
// shown as `unrecognised`, and what is shown parses against the contract.
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const at = "2026-12-17T12:30:00.000Z";
const item = (result: string, evidence: unknown) =>
  verificationItem(
    { id: crypto.randomUUID(), check: "connector_read", result, evidence, addressClass: null },
    at,
  );
const base = {
  fetched_at: at,
  provider: "woocommerce",
  object_id: null,
  object_status: null,
  amount_minor: null,
  currency: null,
  created_at: null,
  last_edited_time: null,
  posted_at: null,
  properties_checked: null,
  matched_by: null,
  failed: null,
  error: null,
};

describe("the WooCommerce connector_read in the receipt", () => {
  it("a pass keeps the object id and the time, and no content", () => {
    const [x] = item("pass", {
      ...base,
      verdict: "pass",
      object_id: "4411",
      object_status: "draft",
      created_at: "2026-12-17T12:29:00.000Z",
      matched_by: "reported",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "woocommerce", verdict: "pass" });
  });

  it("a manual refund is a mismatch on the status, not unrecognised", () => {
    const [x] = item("fail", {
      ...base,
      verdict: "mismatch",
      object_id: "9001",
      failed: "status",
      matched_by: "reported",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({
      provider: "woocommerce",
      verdict: "mismatch",
      failed: "status",
    });
  });

  it("an unknown with clock_skew keeps the provider and the code", () => {
    const [x] = item("unknown", { ...base, verdict: "unknown", error: "clock_skew" });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "woocommerce", error: "clock_skew" });
  });

  it("a provider the contract does not know still has no typed evidence", () => {
    expect(
      item("unknown", {
        ...base,
        provider: "woocommercex",
        verdict: "unknown",
        error: "no_credential",
      }),
    ).toEqual([]);
  });
});
