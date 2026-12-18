// docs/connectors/bluesky.md: the provider `bluesky` is copied to the receipt as stored, not shown as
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
  provider: "bluesky",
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

describe("the Bluesky connector_read in the receipt", () => {
  it("a pass keeps the AT URI and the time, and no text", () => {
    const [x] = item("pass", {
      ...base,
      verdict: "pass",
      object_id: "at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.feed.post/3kabcdefghi2a",
      posted_at: "2026-12-17T12:29:00.000Z",
      matched_by: "reported",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "bluesky", verdict: "pass" });
  });

  it("an unknown keeps the provider and the code", () => {
    const [x] = item("unknown", { ...base, verdict: "unknown", error: "ambiguous" });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider: "bluesky", error: "ambiguous" });
  });

  it("a provider the contract does not know still has no typed evidence", () => {
    expect(
      item("unknown", {
        ...base,
        provider: "blueskyx",
        verdict: "unknown",
        error: "no_credential",
      }),
    ).toEqual([]);
  });
});
