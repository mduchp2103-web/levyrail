// R10-F8 (C12, round 3): "Offer ends: in 2 hours" does not tick on an open tab, and a phone cannot
// hover for the exact time. The Overview's "Offer ends" shows the exact UTC instant in sight beside
// its words; other times keep it for hover and screen readers only. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { Overview } from "../src/Overview.js";
import { Time } from "../src/ui/Time.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);

const row = (id: string, site: string, expires: string): ActionStatus =>
  ({
    action_id: id,
    type: "wordpress.update_post",
    site_id: site,
    status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    evidence_level: null,
    expires_at: expires,
    closed_at: null,
  }) as ActionStatus;

describe.each([
  [ORG_A, ACTION_A1, SITE_A, "2026-12-19T03:00:00Z", "19 Dec 2026, 03:00 UTC"],
  [ORG_B, ACTION_B1, SITE_B, "2027-01-02T17:45:00Z", "2 Jan 2027, 17:45 UTC"],
])("the Overview's Offer ends (%s)", (_org, action, site, expires, exact) => {
  it("shows the exact UTC instant in sight", async () => {
    render(
      <Overview
        api={{
          verifiedRates: () => Promise.reject(new Error("down")),
          listActions: () =>
            Promise.resolve({ data: [row(action, site, expires)], next_cursor: null }),
          getBudget: () => Promise.reject(new Error("down")),
          getOnboarding: () => Promise.reject(new Error("down")),
        }}
      />,
    );
    const region = await screen.findByRole("region", { name: "Waiting for approval" });
    const shown = await within(region).findByText(`· ${exact}`, { exact: false });
    expect(shown.className).toBe("lr-time-exact");
  });
});

it("a time without `exact` keeps its instant for hover and screen readers only", () => {
  render(<Time at="2026-12-19T03:00:00Z" now={Date.parse("2026-12-19T01:00:00Z")} />);
  expect(document.querySelector(".lr-time-exact")).toBeNull();
  expect(document.querySelector(".lr-visually-hidden")?.textContent).toBe(
    ", 19 Dec 2026, 03:00 UTC",
  );
});
