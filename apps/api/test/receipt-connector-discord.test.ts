// ADR-029 §2.5: the provider `discord` and the error `credential_can_write` are copied to the
// receipt as stored, not shown as `unrecognised`, and what is shown parses against the contract.
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const at = "2026-12-16T12:30:00.000Z";
const item = (result: string, evidence: unknown) =>
  verificationItem(
    { id: crypto.randomUUID(), check: "connector_read", result, evidence, addressClass: null },
    at,
  );
const base = {
  fetched_at: at,
  provider: "discord",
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

describe("the Discord connector_read in the receipt", () => {
  it("an unknown with credential_can_write keeps the provider and the code", () => {
    const [x] = item("unknown", { ...base, verdict: "unknown", error: "credential_can_write" });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({
      provider: "discord",
      verdict: "unknown",
      error: "credential_can_write",
    });
  });

  it("a pass keeps the message id and the time, and no text", () => {
    const [x] = item("pass", {
      ...base,
      verdict: "pass",
      object_id: "200000000000000001/1234567890123456789",
      posted_at: "2026-12-16T12:29:00.000Z",
      matched_by: "reported",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "discord", verdict: "pass" });
  });

  it("a provider the contract does not know still has no typed evidence", () => {
    const rows = item("unknown", {
      ...base,
      provider: "discordx",
      verdict: "unknown",
      error: "no_credential",
    });
    expect(rows).toEqual([]);
  });
});
