// #1035: the F1c codes of `connector_read` (failed `title`, error `reported_missing` and
// `scope_missing`) are copied to the receipt as stored, not shown as `unrecognised`. The lists in
// receipt-json.ts are also checked against the contract at typecheck, so a code the contract adds
// cannot be dropped again.
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const at = "2026-12-09T12:30:00.000Z";
const item = (result: string, evidence: unknown) =>
  verificationItem(
    { id: crypto.randomUUID(), check: "connector_read", result, evidence, addressClass: null },
    at,
  );
const base = (provider: string) => ({
  fetched_at: at,
  provider,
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
});

describe("the F1c connector_read codes in the receipt", () => {
  it.each([
    ["notion", "reported_missing"],
    ["shopify", "scope_missing"],
    ["notion", "scope_missing"],
  ])("%s unknown with error %s keeps the code", (provider, error) => {
    const [x] = item("unknown", { ...base(provider), verdict: "unknown", error });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ verdict: "unknown", error });
  });

  it.each(["notion", "shopify"])("%s mismatch on the title keeps failed title", (provider) => {
    const [x] = item("fail", {
      ...base(provider),
      verdict: "mismatch",
      object_id: "obj_1",
      failed: "title",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ verdict: "mismatch", failed: "title" });
  });

  it("a code the contract does not know is still shown as unrecognised", () => {
    const [x] = item("unknown", { ...base("shopify"), verdict: "unknown", error: "scope_gone" });
    expect(x?.evidence).toMatchObject({ error: "unrecognised" });
  });
});
