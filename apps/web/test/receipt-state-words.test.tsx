// The receipt's three states read in words, each followed by the API's code (C12 8067116765, C9
// 8067645871). An unbacked VERIFIED reads "Outcome unknown" with the code UNKNOWN, never the code
// VERIFIED, and keeps its reason line (hard rule 6; C9 8067775361). Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { statusLabel } from "../src/ui/Badge.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

function signedIn(org: string, change: (r: ActionReceipt) => ActionReceipt = (r) => r) {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  let seen: ActionReceipt | undefined;
  return {
    api: {
      getActionReceipt: async (id: string) => (seen = change(await fake.getActionReceipt(id))),
    },
    seen: () => seen,
  };
}
const region = (name: string) => within(screen.getByRole("region", { name }));
const pill = (name: string) =>
  screen.getByRole("region", { name }).querySelector("h2 + p > .lr-badge")?.textContent;
const codeOf = (name: string) =>
  screen.getByRole("region", { name }).querySelector("h2 + p > code")?.textContent;

describe("receipt: states in words, the API's code after each", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s: Authorization and Execution read in words, then their codes", async (org, id) => {
    const s = signedIn(org);
    render(<ReceiptPage api={s.api} id={id} />);
    await screen.findByRole("region", { name: "Execution" });
    const r = s.seen();
    if (r === undefined) throw new Error("no receipt read");
    for (const [name, status] of [
      ["Authorization", r.authorization.status],
      ["Execution", r.execution.status],
    ] as const) {
      expect(pill(name)).toBe(statusLabel(status));
      expect(pill(name)).not.toBe(status);
      expect(codeOf(name)).toBe(status);
    }
    expect(codeOf("Verification")).toMatch(/^[A-Z_]+$/);
  });

  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])(
    "org %s: an unbacked VERIFIED reads Outcome unknown, code UNKNOWN, with its reason",
    async (org, id) => {
      const unbacked = (r: ActionReceipt) =>
        ({
          ...r,
          execution: { ...r.execution, status: "SUCCEEDED" },
          verification: { ...r.verification, status: "VERIFIED", results: [] },
        }) as ActionReceipt;
      render(<ReceiptPage api={signedIn(org, unbacked).api} id={id} />);
      await screen.findByRole("region", { name: "Execution" });
      expect(pill("Verification")).toBe("Outcome unknown");
      expect(codeOf("Verification")).toBe("UNKNOWN");
      expect(region("Verification").queryByText("VERIFIED", { selector: "code" })).toBeNull();
      region("Verification").getByText(
        "(the receipt says VERIFIED but does not carry passing evidence for every check)",
        { exact: false },
      );
      expect(document.querySelector(".lr-badge--success")).toBeNull();
    },
  );
});
