import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

// C9 nit on #2198: when more can be loaded, Approvals says it in Activity's words (W11-3), so a
// screen reader user hears one phrase across both lists.
describe.each([
  [ORG_A, SITE_A],
  [ORG_B, SITE_B],
])("Approvals status with a next page (org %s)", (org, site) => {
  it('says "<n> action(s) so far. Load more shows the rest."', async () => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(org);
    render(
      <ActionQueue
        api={{
          listActions: (q) => api.listActions(q).then((page) => ({ ...page, next_cursor: "next" })),
        }}
      />,
    );
    await screen.findAllByText(site, { selector: "td" });
    const rows = screen.getAllByRole("row").length - 1;
    await waitFor(() => {
      const status = screen
        .getAllByRole("status")
        .find((s) => s.classList.contains("lr-visually-hidden"));
      expect(status?.textContent).toBe(
        `${String(rows)} ${rows === 1 ? "action" : "actions"} so far. Load more shows the rest.`,
      );
    });
  });
});
