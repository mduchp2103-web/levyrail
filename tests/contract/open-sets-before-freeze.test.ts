// B3 and N9 of C1's confirmation of §4 (#278, founder's leave of 2/12 08:34): two values that a
// later release may extend are plain strings in the document, so adding one after the freeze is not
// a breaking change (spec §1.9): the `snapshot_schema` of a proposal and the `reason` of a receipt's
// policy.
import { ProposeGenericActionResponse } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";

const ID = "01900000-0000-7000-8000-000000000000";
const schemas = loadDoc().components.schemas as Record<string, Record<string, unknown>>;
describe("a schema id that a later release adds", () => {
  const response = {
    action_id: ID,
    type: "http.request",
    execution_mode: "delegated",
    snapshot_schema: "levyrail.action.v1",
    snapshot_hash: "a".repeat(64),
    expires_at: "2026-12-10T10:00:00Z",
    policy: { version: null, decision: "REQUIRE_APPROVAL" },
  };

  it("is accepted for the snapshot of a proposal, in the lower-case id form only", () => {
    const parses = (snapshot_schema: unknown) =>
      ProposeGenericActionResponse.safeParse({ ...response, snapshot_schema }).success;
    expect(parses("levyrail.action.v1")).toBe(true);
    expect(parses("levyrail.action.v2")).toBe(true);
    expect(parses("")).toBe(false);
    expect(parses("Levyrail Action")).toBe(false);
    expect(parses(1)).toBe(false);
  });

  it("is a plain string, marked open, in the document (no const, no pattern)", () => {
    const s = (
      schemas.ProposeGenericActionResponse?.properties as Record<string, Record<string, unknown>>
    ).snapshot_schema as Record<string, unknown>;
    expect(s["x-levyrail-open-set"]).toBe(true);
    for (const k of ["const", "enum", "pattern"]) expect(s).not.toHaveProperty(k);
  });

  it("is the same for the reason of the policy of a receipt", () => {
    const text = JSON.stringify(schemas.ActionReceiptV1);
    expect(text).not.toContain('"const":"no_policy"');
    expect(text).not.toContain('"const":"policy_unreadable"');
  });
});
