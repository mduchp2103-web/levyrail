import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { CostTable } from "../src/CostTable.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { createFakeApi } from "../src/fake-api.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 18 finding 9 (C9 8040924184): words a newcomer meets with no explanation get one hint each,
// on hover. The visible word stays and stays the accessible name.
const OFFER = "After this time the approval request expires and the action will not run.";

describe.each([ORG_A, ORG_B])("hints in %s", (org) => {
  it("Approvals: Offer ends says what happens at that time", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    const head = await screen.findByRole("columnheader", { name: "Offer ends" });
    expect(head.getAttribute("title")).toBe(OFFER);
  });

  it("the setup checklist: Not tracked yet says why", async () => {
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(org);
    const api: SetupApi = {
      listApiKeys: (cursor) => account.listApiKeys(cursor),
      listChatIdentities: () => Promise.resolve({ identities: [] }),
      getPolicy: () => Promise.resolve({ version: null }),
    };
    render(<SetupChecklist api={api} actionSeen={true} keyMade={false} />);
    await waitFor(() => {
      expect(screen.getByTestId("setup-decide").textContent).toContain("Not tracked yet");
    });
    const word = screen.getByText("Not tracked yet");
    expect(word.getAttribute("title")).toBe("Levyrail cannot see this step from here yet.");
  });
});

describe("the receipt's cost columns", () => {
  it("each money column says what it holds; Line and Status need none", () => {
    render(
      <CostTable
        cost={{ currency: "USD", lines: [], total: { state: "pending", known_micros: "0" } }}
      />,
    );
    const title = (name: string) =>
      screen.getByRole("columnheader", { name }).getAttribute("title");
    expect(title("Estimated")).toBe("Set before it ran; the cell says on what basis");
    expect(title("Reserved")).toBe("Held from the budget before it ran");
    expect(title("Metered")).toBe("Recorded after it ran; the cell says on what basis");
    expect(title("Reconciled")).toBe("Matched against the provider's bill");
    expect(title("Best known")).toBe("Reconciled if known, else metered");
    expect(title("Line")).toBeNull();
    expect(title("Status")).toBeNull();
  });
});
