// ADR-032 §3.3: the closed table from a judge's result and code to a verification's verdict, and
// the stored payload's one form (§3.4, §3.5). Pure; no tenant data.
import { describe, expect, it } from "vitest";
import { objectKeyOf, storedPayload, verdictOf } from "../src/verify/verify-only.js";

const read = (
  result: "pass" | "fail" | "unknown",
  e: { failed?: string; error?: string } = {},
  portError: string | null = null,
) => ({
  portError,
  judged: { result, evidence: { failed: e.failed ?? null, error: e.error ?? null } },
});

describe("verdictOf (ADR-032 §3.3)", () => {
  it("VERIFIED needs at least one read, and every read passed", () => {
    expect(verdictOf([read("pass")])).toEqual({ verdict: "VERIFIED", code: null, failed: null });
    expect(verdictOf([read("pass"), read("pass")]).verdict).toBe("VERIFIED");
    expect(verdictOf([])).toEqual({ verdict: "UNVERIFIABLE", code: "invalid_plan", failed: null });
    expect(verdictOf([read("pass"), read("unknown", { error: "ambiguous" })]).verdict).toBe(
      "UNVERIFIABLE",
    );
  });

  it("MISMATCH for each listed failure, with failed = code; the first read that did not pass decides", () => {
    for (const f of ["title", "status", "text", "properties", "wrong_parent", "author", "amount", "currency"])
      expect([f, verdictOf([read("fail", { failed: f })])]).toEqual([f, { verdict: "MISMATCH", code: f, failed: f }]); // prettier-ignore
    expect(
      verdictOf([
        read("pass"),
        read("fail", { failed: "title" }),
        read("fail", { failed: "amount" }),
      ]),
    ).toEqual({ verdict: "MISMATCH", code: "title", failed: "title" });
  });

  it("the age check is UNVERIFIABLE with its failed set; any other failure is UNVERIFIABLE", () => {
    expect(verdictOf([read("fail", { failed: "object_older_than_token" })])).toEqual({
      verdict: "UNVERIFIABLE",
      code: "object_older_than_token",
      failed: "object_older_than_token",
    });
    expect(verdictOf([read("fail", { failed: "something_new" })])).toEqual({
      verdict: "UNVERIFIABLE",
      code: "something_new",
      failed: null,
    });
  });

  it("NOT_FOUND only on a read that answered; the same code as a port error is UNVERIFIABLE", () => {
    for (const c of ["item_not_found", "page_not_found", "reported_not_in_channel", "reported_not_in_payment"])
      expect([c, verdictOf([read("unknown", { error: c })])]).toEqual([c, { verdict: "NOT_FOUND", code: c, failed: null }]); // prettier-ignore
    expect(verdictOf([read("unknown", { error: "item_not_found" }, "item_not_found")])).toEqual({
      verdict: "UNVERIFIABLE",
      code: "item_not_found",
      failed: null,
    });
  });

  it("PENDING for pending, not_published and the port's provider_unavailable", () => {
    for (const c of ["pending", "not_published"])
      expect(verdictOf([read("unknown", { error: c })]).verdict).toBe("PENDING");
    expect(verdictOf([read("unknown", { error: "x" }, "provider_unavailable")])).toEqual({
      verdict: "PENDING",
      code: "provider_unavailable",
      failed: null,
    });
  });

  it("every other code is UNVERIFIABLE, and a code not of the stored form is `malformed`", () => {
    for (const c of ["same_second_as_token", "ambiguous", "read_truncated", "invalid_plan", "account_mismatch", "scope_missing"])
      expect(verdictOf([read("unknown", { error: c })])).toEqual({ verdict: "UNVERIFIABLE", code: c, failed: null }); // prettier-ignore
    for (const p of ["no_credential", "read_failed", "credential_can_write"])
      expect(verdictOf([read("unknown", {}, p)]).code).toBe(p);
    for (const bad of [undefined, "", "Upper", "a-b", "x".repeat(65)])
      expect(verdictOf([read("unknown", bad === undefined ? {} : { error: bad })]).code).toBe("malformed"); // prettier-ignore
  });
});

describe("objectKeyOf (§3.4, 0154)", () => {
  it("is the evidence's object_id when it fits the stored key, else null", () => {
    for (const ok of ["7f1c@2027-01-15T08:00:00.000Z", "x", "a".repeat(512)])
      expect(objectKeyOf(ok)).toBe(ok);
    for (const bad of [null, undefined, 7, "", "a b", "pagé", "a".repeat(513), "x\n"])
      expect([bad, objectKeyOf(bad)]).toEqual([bad, null]);
  });
});

describe("storedPayload (§3.4, §3.5)", () => {
  it("is prepare's payload_schema and payload, or null for anything else", () => {
    const ok = { payload_schema: "levyrail.notion_update_page.v1", payload: { page_id: "p" } };
    expect(storedPayload(ok)).toEqual(ok);
    for (const bad of [
      null,
      undefined,
      {},
      [],
      "x",
      { payload_schema: 1, payload: {} },
      { payload_schema: "s" },
      { payload_schema: "s", payload: [] },
    ])
      // prettier-ignore
      expect(storedPayload(bad)).toBeNull();
  });
});
