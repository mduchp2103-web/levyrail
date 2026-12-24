// Walk 12, finding 9: a receipt with no attempts or no checks yet gave an empty <ul>, which a screen
// reader announces as "list, 0 items". The list is now there only when it has items. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe.each([
  [ORG_A, ACTION_A1],
  [ORG_B, ACTION_B1],
])("receipt in workspace %s", (org, action) => {
  it("an action not run yet: Execution and Verification hold no empty list", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ReceiptPage api={fake} id={action} />);
    for (const name of ["Execution", "Verification"]) {
      const section = await screen.findByRole("region", { name });
      expect(within(section).queryByRole("list")).toBeNull();
    }
  });
});
