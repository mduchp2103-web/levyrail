// The private receipt's three states as C12 badges (redesign spec v1, Receipt). The words are the
// API's; an unbacked VERIFIED is UNKNOWN in the warning tone with its reason outside the pill.
// Two tenants: each org reads its own receipt.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

function signedIn(org: string, change: (r: ActionReceipt) => ActionReceipt = (r) => r) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  return { getActionReceipt: async (id: string) => change(await fake.getActionReceipt(id)) };
}
const badgeOf = (name: string) =>
  screen.getByRole("region", { name }).querySelector("h2 + p > .lr-badge");

describe("receipt page: the three states as badges (C12 components)", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: each state is a badge; authorization and execution in the list's words",
    async (org, id) => {
      render(<ReceiptPage api={signedIn(org)} id={id} />);
      await screen.findByRole("region", { name: "Execution" });
      expect(badgeOf("Verification")?.textContent).toMatch(/^[A-Z_]+$/);
      expect(badgeOf("Execution")?.textContent).toMatch(/^[A-Z][a-z ]+$/);
      expect(badgeOf("Authorization")?.textContent).toBe("Pending");
      expect(badgeOf("Authorization")?.classList.contains("lr-badge--warning")).toBe(true);
      expect(document.querySelector(".lr-badge--success")).toBeNull();
    },
  );

  it("an unbacked VERIFIED: an UNKNOWN pill in the warning tone, the reason outside it", async () => {
    const unbacked = (r: ActionReceipt) =>
      ({
        ...r,
        execution: { ...r.execution, status: "SUCCEEDED" },
        verification: { ...r.verification, status: "VERIFIED", results: [] },
      }) as ActionReceipt;
    render(<ReceiptPage api={signedIn(ORG_A, unbacked)} id={ACTION_A1} />);
    await screen.findByRole("region", { name: "Execution" });
    const badge = badgeOf("Verification");
    expect(badge?.textContent).toBe("UNKNOWN");
    expect(badge?.classList.contains("lr-badge--warning")).toBe(true);
    within(screen.getByRole("region", { name: "Verification" })).getByText(
      /does not carry passing evidence/,
      { selector: ".lr-state-reason" },
    );
    expect(document.querySelector(".lr-badge--success")).toBeNull();
  });
});
