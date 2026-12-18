// Overview polish (C12 nits on #1718/#1746): the two week cards keep their trend row from the first
// paint (no layout shift when the Sparkline arrives), and the setup card comes after both lists in
// the success state too, not only when its read fails. Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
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

const never = () => new Promise<never>(() => undefined);

const api = (action: string, site: string, week: "pending" | "failed") => ({
  verifiedRates: week === "pending" ? never : () => Promise.reject(new Error("down")),
  listActions: () => Promise.resolve({ data: [row(action, site)], next_cursor: null }),
  getBudget: never,
  getOnboarding: () =>
    Promise.resolve({
      agent_key: true,
      agent_called: false,
      sandbox_action: false,
      person_decided: false,
      chat_connected: false,
      policy_published: false,
    }),
});

const card = (label: string) => screen.getByRole("group", { name: label });

describe.each([
  [ORG_A, ACTION_A1, SITE_A],
  [ORG_B, ACTION_B1, SITE_B],
])("Overview polish (%s)", (_org, action, site) => {
  it("the two week cards hold their trend row while the week is still being read", () => {
    render(<Overview api={api(action, site, "pending")} />);
    for (const label of ["Actions, 7 days", "Verified, 7 days"])
      expect(card(label).querySelector(".lr-stat-trend")).not.toBeNull();
    for (const label of ["Waiting for you", "Spent"])
      expect(card(label).querySelector(".lr-stat-trend")).toBeNull();
  });

  it("the two week cards keep the row when the week could not be read", async () => {
    render(<Overview api={api(action, site, "failed")} />);
    await screen.findAllByText("Not available");
    for (const label of ["Actions, 7 days", "Verified, 7 days"])
      expect(card(label).querySelector(".lr-stat-trend")).not.toBeNull();
  });

  it("the setup checklist follows both action lists once its read answers", async () => {
    render(<Overview api={api(action, site, "pending")} />);
    const setup = await screen.findByText("Set up Levyrail");
    for (const name of ["Waiting for approval", "Recent actions"]) {
      const list = screen.getByRole("region", { name });
      expect(list.compareDocumentPosition(setup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
});
