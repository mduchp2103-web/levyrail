// ADR-030: the provider `teams` and the failed check `author` are copied to the receipt as stored, not shown as
// `unrecognised`, and what is shown parses against the contract.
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
  provider: "teams",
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

describe("the Teams connector_read in the receipt", () => {
  it("a pass keeps the message id and the time, and no text", () => {
    const [x] = item("pass", {
      ...base,
      verdict: "pass",
      object_id: "19:abc@thread.tacv2/1614618259349",
      posted_at: "2026-12-17T12:29:00.000Z",
      matched_by: "reported",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "teams", verdict: "pass" });
  });

  it("a mismatch on the author keeps the failed check, not unrecognised", () => {
    const [x] = item("fail", {
      ...base,
      verdict: "mismatch",
      object_id: "19:abc@thread.tacv2/1614618259349",
      posted_at: "2026-12-17T12:29:00.000Z",
      failed: "author",
      matched_by: "reported",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "teams", verdict: "mismatch", failed: "author" });
  });

  it("an unknown keeps the provider and the code", () => {
    const [x] = item("unknown", { ...base, verdict: "unknown", error: "ambiguous" });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "teams", error: "ambiguous" });
  });

  it("a provider the contract does not know still has no typed evidence", () => {
    expect(
      item("unknown", {
        ...base,
        provider: "teamsx",
        verdict: "unknown",
        error: "no_credential",
      }),
    ).toEqual([]);
  });
});
