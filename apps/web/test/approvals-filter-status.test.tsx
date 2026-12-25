import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// Walk 21: changing the Approvals State filter replaced the table with "No actions." in silence;
// Activity says what its filter did in a status line. Approvals now does too.
function show(org: string) {
  const api = createFakeApi(twoOrgs());
  api.signInAs(org);
  render(<ActionQueue api={api} />);
}

const status = () =>
  screen.getAllByRole("status").find((s) => s.classList.contains("lr-visually-hidden"));

describe.each([
  [ORG_A, SITE_A],
  [ORG_B, SITE_B],
])("Approvals: the filter's result is announced (org %s)", (org, site) => {
  it("a state with no action says so; All says how many are shown", async () => {
    show(org);
    fireEvent.change(screen.getByLabelText("State"), { target: { value: "" } });
    await screen.findAllByText(site, { selector: "td" });
    const rows = screen.getAllByRole("row").length - 1;
    expect(rows).toBeGreaterThan(0);
    await waitFor(() => {
      expect(status()?.textContent).toBe(
        `${String(rows)} ${rows === 1 ? "action" : "actions"} shown.`,
      );
    });

    fireEvent.change(screen.getByLabelText("State"), { target: { value: "DENIED" } });
    await waitFor(() => {
      expect(status()?.textContent).toBe("No actions in this view.");
    });
  });
});
