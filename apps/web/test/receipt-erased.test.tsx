// ADR-010 §2.5: the receipt of an action whose content was erased. `snapshot.erased_at` is a
// time, `snapshot.content` is null, every verification item has `evidence: null`, and the page says
// so in the ADR's words. Hard rule 6 still holds for a receipt that does NOT say it was erased: a
// null evidence there is no evidence. Two tenants: the fake holds orgs A and B; only A's is read.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { erasedAtOf, evidenced, verificationLabel, verifiedHolds } from "../src/evidence.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const ERASED_AT = "2026-12-06T10:00:00Z";
const passNull = { result_id: "r1", check: "wp_read", result: "pass", checked_at: ERASED_AT };

function fakeWith(change: (r: ActionReceipt) => ActionReceipt) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(ORG_A);
  return { getActionReceipt: async (id: string) => change(await fake.getActionReceipt(id)) };
}
const show = (api: Parameters<typeof ReceiptPage>[0]["api"]) =>
  render(<ReceiptPage api={api} id={ACTION_A1} />);
const region = (name: string) => within(screen.getByRole("region", { name }));

const verifiedWith =
  (erasedAt: string | null | undefined) =>
  (r: ActionReceipt): ActionReceipt =>
    ({
      ...r,
      evidence_level: "verified",
      execution: { ...r.execution, status: "SUCCEEDED" },
      snapshot: {
        ...r.snapshot,
        content: erasedAt === undefined || erasedAt === null ? r.snapshot.content : null,
        ...(erasedAt === undefined ? {} : { erased_at: erasedAt }),
      },
      verification: { status: "VERIFIED", results: [{ ...passNull, evidence: null }] },
    }) as ActionReceipt;

describe("evidence rule with an erased receipt (evidence.ts)", () => {
  it("a null evidence is evidence only when the receipt says it was erased", () => {
    const results = [{ result: "pass", evidence: null }];
    expect(evidenced(results)).toBe(false);
    expect(evidenced(results, null)).toBe(false);
    expect(evidenced(results, "")).toBe(false);
    expect(evidenced(results, ERASED_AT)).toBe(true);
    expect(verifiedHolds("SUCCEEDED", "VERIFIED", results)).toBe(false);
    expect(verifiedHolds("SUCCEEDED", "VERIFIED", results, ERASED_AT)).toBe(true);
    expect(verificationLabel("VERIFIED", results)).toMatch(/^UNKNOWN/);
    expect(verificationLabel("VERIFIED", results, ERASED_AT)).toBe("VERIFIED");
  });

  it("erasure does not make a failing or empty result pass", () => {
    expect(evidenced([{ result: "fail", evidence: null }], ERASED_AT)).toBe(false);
    expect(evidenced([], ERASED_AT)).toBe(false);
    expect(evidenced([{ result: "pass", evidence: "x" }], ERASED_AT)).toBe(false);
  });
});

describe("receipt page of an erased action", () => {
  it("says the content was erased, in the words of ADR-010 §2.5, and prints no 'null'", async () => {
    show(fakeWith(verifiedWith(ERASED_AT)));
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).toContain(
      `The content of this action was erased at ${ERASED_AT} at the customer's request. The record of what happened is kept.`,
    );
    const verification = region("Verification");
    verification.getByText("VERIFIED");
    expect(verification.getByText(/wp_read: pass/).textContent).not.toMatch(/null/);
    verification.getByText("The evidence was erased with the content.");
  });

  it("keeps the hash as a record and does not offer it as a check of the content", async () => {
    show(fakeWith(verifiedWith(ERASED_AT)));
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).toMatch(/kept as a record, no longer recomputable/);
  });

  it("a receipt with no erased_at and a null evidence stays UNKNOWN, and says no evidence is stored", async () => {
    show(fakeWith(verifiedWith(undefined)));
    await screen.findByRole("region", { name: "Execution" });
    const verification = region("Verification");
    expect(
      verification.getByText("Outcome unknown", { selector: ".lr-badge" }).classList,
    ).toContain("lr-badge--warning");
    verification.getByText(/does not carry passing evidence/, { selector: ".lr-state-reason" });
    expect(document.body.textContent).not.toMatch(/erased/i);
    expect(document.body.textContent).not.toMatch(/\bnull\b/);
    verification.getByText("No evidence is stored for this check.");
    expect(document.body.textContent).not.toMatch(/Verified: Levyrail read the result itself/);
  });

  it("an erased_at of null reads like an absent one (an action that was not erased)", async () => {
    show(fakeWith(verifiedWith(null)));
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).not.toMatch(/was erased/);
    region("Verification").getByText("Outcome unknown");
  });
});

describe("what counts as erased (one rule, erasedAtOf)", () => {
  it("needs a non-empty string time AND a null content; anything else is not erased", () => {
    expect(erasedAtOf({ erased_at: ERASED_AT, content: null })).toBe(ERASED_AT);
    expect(erasedAtOf({ erased_at: ERASED_AT, content: { title: "x" } })).toBeNull();
    expect(erasedAtOf({ erased_at: ERASED_AT })).toBeNull();
    expect(erasedAtOf({ erased_at: "", content: null })).toBeNull();
    expect(erasedAtOf({ erased_at: 123, content: null })).toBeNull();
    expect(erasedAtOf({ erased_at: {}, content: null })).toBeNull();
    expect(erasedAtOf({ erased_at: null, content: null })).toBeNull();
  });

  it.each([
    ["an empty time", ""],
    ["a number", 123],
    ["an object", {}],
  ])("%s as erased_at reads as not erased: UNKNOWN, no banner, no crash", async (_, bad) => {
    show(
      fakeWith((r) => {
        const v = verifiedWith(ERASED_AT)(r);
        return { ...v, snapshot: { ...v.snapshot, erased_at: bad } } as unknown as ActionReceipt;
      }),
    );
    await screen.findByRole("region", { name: "Execution" });
    expect(document.body.textContent).not.toMatch(/was erased/);
    expect(document.body.textContent).not.toMatch(/no longer recomputable/);
    region("Verification").getByText("Outcome unknown");
    region("Verification").getByText("No evidence is stored for this check.");
  });

  it("a time with the content still present is not erasure: UNKNOWN, not Verified", async () => {
    show(
      fakeWith((r) => {
        const v = verifiedWith(ERASED_AT)(r);
        return { ...v, snapshot: { ...v.snapshot, content: { title: "still here" } } };
      }),
    );
    await screen.findByRole("region", { name: "Execution" });
    region("Verification").getByText("Outcome unknown");
    expect(document.body.textContent).not.toMatch(/Verified: Levyrail read the result itself/);
    expect(document.body.textContent).not.toMatch(/was erased/);
  });
});

describe("action detail of an erased action", () => {
  const detail = (change: (r: ActionReceipt) => ActionReceipt) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    return {
      ...fake,
      getActionReceipt: async (id: string) => change(await fake.getActionReceipt(id)),
    };
  };

  it("keeps VERIFIED for an erased receipt, and UNKNOWN for a null evidence that is not", async () => {
    const erased = detail(verifiedWith(ERASED_AT));
    const first = render(<ActionDetail api={erased} id={ACTION_A1} />);
    await screen.findByText("Verification");
    expect(first.container.textContent).not.toMatch(/UNKNOWN \(the receipt says VERIFIED/);
    cleanup();
    render(<ActionDetail api={detail(verifiedWith(undefined))} id={ACTION_A1} />);
    await screen.findByText("Verification");
    expect(document.body.textContent).not.toMatch(/Verified: Levyrail read the result itself/);
  });
});
