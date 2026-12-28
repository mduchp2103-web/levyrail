import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * R10-F11 (C12 8146491570; words C9 8147136500): an action of another client read "Not found. The
 * action does not exist or is not visible to you." and said nothing of the client switch at the
 * top. Now, where the page has the Clients switch, it names it; elsewhere it names the workspace.
 * Two orgs, each asking for the other's action.
 */
afterEach(cleanup);

const WITH =
  "Not found. This action does not exist, or it belongs to another client or workspace. To look there, switch with Clients in the menu.";
const WITHOUT =
  "Not found. This action does not exist, or it belongs to a workspace you are not in.";

describe.each([
  [ORG_A, ACTION_B1],
  [ORG_B, ACTION_A1],
] as const)("R10-F11, org %s asking for another org's action", (org, other) => {
  it("with the Clients switch: names it", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionDetail api={fake} id={other} clientSwitch />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`${WITH} Back to approvals`);
  });

  it("without it: names the workspace", async () => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionDetail api={fake} id={other} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`${WITHOUT} Back to approvals`);
    expect(screen.getByRole("link", { name: "Back to approvals" })).toBeTruthy();
  });
});
