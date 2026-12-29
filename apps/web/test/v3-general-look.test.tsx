import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

/**
 * Web v3: General's sections are kit cards, each with its heading first (ops #5 8101556059).
 * Two workspaces: the same frame for each.
 */
afterEach(cleanup);

describe.each([ORG_A, ORG_B])("General, workspace %s", (org) => {
  it("Actions today and the kill switch are kit cards", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    render(<UsageAndSwitch api={fake} />);
    await screen.findByTestId("org-switch");
    for (const name of ["Usage", "Kill switch"])
      expect(screen.getByRole("region", { name }).className).toContain("lr-card");
  });
});
