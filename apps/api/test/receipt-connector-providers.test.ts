// C4 on #1660: the receipt's list of providers it copies (`CONNECTOR_READ_PROVIDERS` in
// receipt-json.ts) is written by hand, and `satisfies` checks only that each member is valid, not that
// none is missing. A provider the contract adds and the list lacks would give a row with no typed
// evidence, silently, so this fails for EVERY member of the contract's list. Two-tenant data: N/A
// (a pure projection of one stored row, no tenant data is read).
import { ActionReceiptV1, CONNECTOR_PROVIDERS } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const at = "2026-12-18T10:00:00.000Z";
const row = (provider: string) => ({
  id: crypto.randomUUID(),
  check: "connector_read",
  result: "unknown",
  evidence: {
    fetched_at: at,
    provider,
    verdict: "unknown",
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
    error: "no_credential",
  },
  addressClass: null,
});

describe("the receipt copies every provider the contract knows", () => {
  it.each([...CONNECTOR_PROVIDERS])("%s: a typed row with its own provider", (provider) => {
    const [x] = verificationItem(row(provider), at);
    expect(x, provider).toBeDefined();
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({ provider, verdict: "unknown", error: "no_credential" });
  });

  it("a provider the contract does not know still has no typed evidence", () => {
    expect(verificationItem(row("mailchimpx"), at)).toEqual([]);
  });
});
