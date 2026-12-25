import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 20: a rejected or cancelled action's receipt said "Closed at …" under Execution NOT_STARTED,
// which read as if a run had closed. When nothing ran, the line says so.
const CLOSED = "2026-12-18T01:00:00.776Z";

function receipt(org: string, id: string, status: "NOT_STARTED" | "SUCCEEDED") {
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  render(
    <ReceiptPage
      api={{
        getActionReceipt: async (x: string) => {
          const r = await fake.getActionReceipt(x);
          return { ...r, execution: { ...r.execution, status, closed_at: CLOSED } };
        },
      }}
      id={id}
    />,
  );
}

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("Receipt, Execution card (org %s)", (org, id) => {
  it("NOT_STARTED: closed without running, with the time", async () => {
    receipt(org, id, "NOT_STARTED");
    const card = await screen.findByRole("region", { name: "Execution" });
    const line = within(card).getByText(/^Closed without running at/);
    expect(line.querySelector("time")?.getAttribute("dateTime")).toBe(CLOSED);
  });

  it('a run that closed keeps "Closed at"', async () => {
    receipt(org, id, "SUCCEEDED");
    const card = await screen.findByRole("region", { name: "Execution" });
    expect(within(card).getByText(/^Closed at/)).toBeTruthy();
    expect(within(card).queryByText(/without running/)).toBeNull();
  });
});
