// The empty state filter names what is missing with a noun: "No action is “<state>”." (C9's nit on
// #2360, 8072179993), never the bare "None is". Two workspaces, two states.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { statusLabel } from "../src/ui/Badge.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

describe.each([ORG_A, ORG_B])("Approvals, org %s: an empty state filter", (org) => {
  it.each(["DENIED", "EXPIRED"])("%s reads “No action is …”", async (state) => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(org);
    render(<ActionQueue api={api} />);
    fireEvent.change(screen.getByLabelText("State"), { target: { value: state } });
    await screen.findByText("No actions.");
    expect(
      screen.getByText(`No action is “${statusLabel(state)}”.`, { exact: false }),
    ).toBeTruthy();
    expect(screen.queryByText(/None is/)).toBeNull();
  });
});
