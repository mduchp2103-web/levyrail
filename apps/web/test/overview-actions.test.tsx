import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { OverviewActions } from "../src/OverviewActions.js";
import type { PlannedApi } from "../src/planned.js";
import { ACTION_A1, ACTION_A2, SITE_A, SITE_B } from "./fixtures.js";

afterEach(cleanup);

const row = (id: string, site: string, authorization: string): ActionStatus =>
  ({
    action_id: id,
    type: "wordpress.update_post",
    site_id: site,
    status: { authorization, execution: "NOT_STARTED", verification: "NOT_CHECKED" },
    evidence_level: null,
    expires_at: "2026-12-19T03:00:00Z",
    closed_at: null,
  }) as ActionStatus;

function api(rows: ActionStatus[]): Pick<PlannedApi, "listActions"> & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    listActions: (q) => {
      calls.push(q);
      return Promise.resolve({ data: rows, next_cursor: null });
    },
  };
}

describe("Overview action lists", () => {
  it("lists the first PENDING actions of two sites as links, with no decision buttons", async () => {
    const a = api([row(ACTION_A1, SITE_A, "PENDING"), row(ACTION_A2, SITE_B, "PENDING")]);
    render(
      <OverviewActions
        api={a}
        title="Waiting for approval"
        query={{ authorization_status: "PENDING" }}
        limit={1}
        allHref="/approvals"
        empty="Nothing waiting."
      />,
    );
    const card = await screen.findByRole("region", { name: "Waiting for approval" });
    const links = await within(card).findAllByRole("link", { name: "wordpress.update_post" });
    expect(links.map((l) => l.getAttribute("href"))).toEqual([`/actions/${ACTION_A1}`]);
    expect(within(card).queryByRole("button", { name: /approve|reject/i })).toBeNull();
    expect(a.calls).toEqual([{ authorization_status: "PENDING", limit: 1 }]);
    within(card).getByRole("link", { name: "See all" });
  });

  it("says so when nothing waits, and offers a retry when the read fails", async () => {
    render(
      <OverviewActions
        api={api([])}
        title="Waiting for approval"
        query={{}}
        limit={3}
        allHref="/"
        empty="Nothing waiting."
      />,
    );
    expect(await screen.findByText("Nothing waiting.")).toBeTruthy();
    cleanup();
    const failing = {
      listActions: vi
        .fn()
        .mockRejectedValueOnce(new Error("x"))
        .mockResolvedValue({ data: [], next_cursor: null }),
    };
    render(
      <OverviewActions
        api={failing}
        title="Recent actions"
        query={{}}
        limit={5}
        allHref="/"
        empty="No actions yet."
      />,
    );
    (await screen.findByRole("button", { name: /try again|retry/i })).click();
    expect(await screen.findByText("No actions yet.")).toBeTruthy();
  });
});
