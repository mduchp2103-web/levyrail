// The Overview's lists stack into one card per row on a phone, each value under its column's
// name (data-label). "Offer ends" has a header with a tooltip, not text, so it had no name and the
// date stood alone (C12, ops #5 8062778384). Every cell of both lists carries its name. Two
// workspaces, two sites.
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
    expires_at: "2099-01-01T03:00:00Z",
    closed_at: null,
  }) as ActionStatus;

const api = (action: string, site: string) => ({
  verifiedRates: () => Promise.reject(new Error("down")),
  listActions: () => Promise.resolve({ data: [row(action, site)], next_cursor: null }),
  getBudget: () => Promise.reject(new Error("down")),
  getOnboarding: () => Promise.reject(new Error("down")),
});

describe.each([
  [ORG_A, ACTION_A1, SITE_A],
  [ORG_B, ACTION_B1, SITE_B],
])("Overview lists stacked (%s)", (_org, action, site) => {
  it("the 'Offer ends' value carries its name, and so does every other cell", async () => {
    render(<Overview api={api(action, site)} />);
    await screen.findAllByRole("link", { name: "wordpress.update_post" });
    const waiting = screen.getByRole("region", { name: "Waiting for approval" });
    const when = waiting.querySelector("td time")?.closest("td");
    expect(when?.getAttribute("data-label")).toBe("Offer ends");
    for (const name of ["Waiting for approval", "Recent actions"]) {
      const cells = within(screen.getByRole("region", { name })).getAllByRole("cell");
      expect(cells.length).toBeGreaterThan(0);
      for (const c of cells) expect(c.getAttribute("data-label") ?? "").not.toBe("");
    }
  });
});
