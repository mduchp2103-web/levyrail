// The receipt of a delegated action shows its execution token and the customer's report
// (ADR-007 §2.3, §2.4; api-spec §4.9). The token is a permission, the report is the customer's
// word: neither makes the action "verified", and a late report is said to have settled nothing.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import type { DelegatedExecution } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ORG_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const token = (
  state: "live" | "redeemed" | "expired" | "revoked",
): NonNullable<DelegatedExecution["token"]> => ({
  issued_at: "2026-12-05T08:00:00Z",
  expires_at: "2026-12-05T08:10:00Z",
  state,
});
const report = (o: {
  late: boolean;
  ref?: string | null;
}): NonNullable<DelegatedExecution["report"]> => ({
  outcome: "succeeded",
  late: o.late,
  external_action_id: o.ref === undefined ? "ch_A123" : o.ref,
  reported_at: "2026-12-05T08:05:00Z",
});

/** Org A's receipt of ACTION_A1 with the given delegated parts, as the real answer carries them. */
async function receiptWith(extra: DelegatedExecution) {
  const orgs = twoOrgs();
  const fake = createFakeApi(orgs);
  fake.signInAs(ORG_A);
  const api = {
    getActionReceipt: async (id: string) => {
      const r = await fake.getActionReceipt(id);
      return {
        ...r,
        execution_mode: "delegated",
        evidence_level: "self_reported",
        execution: { ...r.execution, status: "SUCCEEDED", ...extra },
      } as ActionReceipt;
    },
  };
  render(<ReceiptPage api={api} id={ACTION_A1} />);
  await screen.findByRole("region", { name: "Execution" });
  return within(screen.getByRole("region", { name: "Execution" }));
}

describe("the delegated parts of a receipt", () => {
  it("a live token, no report: the permission is shown as not used yet", async () => {
    const section = await receiptWith({ token: token("live"), report: null });
    expect(
      section.getByText(/Permission to execute: issued at 2026-12-05T08:00:00Z/).textContent,
    ).toContain("valid until 2026-12-05T08:10:00Z, not used yet.");
    expect(document.body.textContent).not.toContain("Reported by the customer");
  });

  it("a report is the customer's word: it carries their reference and never says verified", async () => {
    const section = await receiptWith({
      token: token("redeemed"),
      report: report({ late: false }),
    });
    expect(section.getByText(/Reported by the customer at 2026-12-05T08:05:00Z/).textContent).toBe(
      "Reported by the customer at 2026-12-05T08:05:00Z: succeeded, their reference ch_A123.",
    );
    expect(section.getByText(/Permission to execute/).textContent).toContain("used once.");
    expect(document.body.textContent).not.toMatch(/verified/i);
    expect(screen.getByText("Self-reported by the customer: not checked by Levyrail")).toBeTruthy();
  });

  it("a late report (the server marks its token redeemed) says it settled nothing", async () => {
    const section = await receiptWith({
      token: token("redeemed"),
      report: report({ late: true, ref: null }),
    });
    expect(section.getByText(/Reported by the customer/).textContent).toBe(
      "Reported by the customer at 2026-12-05T08:05:00Z: succeeded. It arrived after the time the permission was valid until, so it did not settle the outcome.",
    );
    expect(section.getByText(/Permission to execute/).textContent).toContain("used once.");
  });

  it.each([
    ["expired", "expired before it was used."],
    ["revoked", "revoked before it was used."],
  ] as const)("a %s token has no report and says it was not used", async (state, said) => {
    const section = await receiptWith({ token: token(state), report: null });
    expect(section.getByText(/Permission to execute/).textContent).toContain(said);
    expect(section.queryByText(/Reported by the customer/)).toBeNull();
  });

  it("an answer without the two fields (a managed action, the fake) shows neither line", async () => {
    const section = await receiptWith({});
    expect(section.queryByText(/Permission to execute/)).toBeNull();
    expect(section.queryByText(/Reported by the customer/)).toBeNull();
  });

  it("an unknown or inherited token state is printed as the server sent it, never guessed", async () => {
    const odd = { ...token("live"), state: "constructor" } as unknown as ReturnType<typeof token>;
    const section = await receiptWith({ token: odd, report: null });
    expect(section.getByText(/Permission to execute/).textContent).toContain("constructor.");
  });
});
