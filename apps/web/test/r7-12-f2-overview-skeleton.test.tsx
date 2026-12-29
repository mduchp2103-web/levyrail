// R7-12-F2 (round 7, C12 8160429152): while the Overview loads, "Waiting for approval" drew 5
// skeleton rows. With one action waiting it then shrank by 317 px at 390, and the cards below it
// jumped up (layout shift 0.21, the worst of the run). It now draws 2 rows while it loads; "Recent
// actions" keeps 5, as it most often fills them. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { Overview } from "../src/Overview.js";
import { OverviewActions } from "../src/OverviewActions.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);

const never = () => new Promise<never>(() => undefined);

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

const loadingRows = (name: string) =>
  within(screen.getByRole("region", { name })).getAllByRole("row").length - 1; // minus the header

describe.each([
  [ORG_A, ACTION_A1, SITE_A],
  [ORG_B, ACTION_B1, SITE_B],
])("the Overview's loading rows (%s)", (_org, action, site) => {
  it("draws 2 rows for Waiting for approval and 5 for Recent actions while they load", () => {
    render(
      <Overview
        api={{ verifiedRates: never, listActions: never, getBudget: never, getOnboarding: never }}
      />,
    );
    expect(loadingRows("Waiting for approval")).toBe(2);
    expect(loadingRows("Recent actions")).toBe(5);
  });

  it("still lists up to its limit once the read answers", async () => {
    const rows = [row(action, site), row(`${action}-2`, site), row(`${action}-3`, site)];
    render(
      <OverviewActions
        api={{ listActions: () => Promise.resolve({ data: rows, next_cursor: null }) }}
        title="Waiting for approval"
        query={{ authorization_status: "PENDING" }}
        limit={5}
        loadingRows={2}
        allHref="/approvals"
        empty="Nothing waiting."
      />,
    );
    const card = screen.getByRole("region", { name: "Waiting for approval" });
    expect(within(card).getAllByRole("row")).toHaveLength(3);
    expect(
      await within(card).findAllByRole("link", { name: "wordpress.update_post" }),
    ).toHaveLength(3);
  });
});
