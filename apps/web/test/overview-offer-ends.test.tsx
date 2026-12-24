// Third first-user walk (24/12): the Overview's "Waiting for approval" list headed its time column
// "Expires", while Approvals and the action page say "Offer ends" for the same moment. One word
// per thing (C12, 8015737587): what ends is the approval offer, so the Overview says "Offer ends"
// too. Recent actions keep "Closed". Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { Overview } from "../src/Overview.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);

const row = (id: string, site: string): ActionStatus =>
  ({
    action_id: id,
    type: "wordpress.update_post",
    site_id: site,
    status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    evidence_level: null,
    expires_at: "2026-12-19T03:00:00Z",
    closed_at: null,
  }) as ActionStatus;

const api = (action: string, site: string) => ({
  verifiedRates: () => Promise.reject(new Error("down")),
  listActions: () => Promise.resolve({ data: [row(action, site)], next_cursor: null }),
  getBudget: () => Promise.reject(new Error("down")),
  getOnboarding: () => Promise.reject(new Error("down")),
});

const headers = (name: string) =>
  within(screen.getByRole("region", { name }))
    .getAllByRole("columnheader")
    .map((h) => h.textContent);

describe.each([
  [ORG_A, ACTION_A1, SITE_A],
  [ORG_B, ACTION_B1, SITE_B],
])("Overview lists (%s)", (_org, action, site) => {
  it("Waiting for approval says 'Offer ends'; Recent actions keeps 'Closed'", async () => {
    render(<Overview api={api(action, site)} />);
    await screen.findAllByRole("link", { name: "wordpress.update_post" });
    expect(headers("Waiting for approval")).toContain("Offer ends");
    expect(headers("Waiting for approval")).not.toContain("Expires");
    expect(headers("Recent actions")).toContain("Closed");
  });
});
