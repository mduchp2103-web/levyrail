// The Overview's setup card comes last (spec v1 order; C12's Lighthouse run on #1718): it appears
// only once its read answers, so placed above the lists it pushed them down (CLS). Two workspaces.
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

const api = (action: string, site: string) => ({
  verifiedRates: () => Promise.reject(new Error("down")),
  listActions: () => Promise.resolve({ data: [row(action, site)], next_cursor: null }),
  getBudget: () => Promise.reject(new Error("down")),
  getOnboarding: () => Promise.reject(new Error("down")),
});

describe.each([
  [ORG_A, ACTION_A1, SITE_A],
  [ORG_B, ACTION_B1, SITE_B],
])("Overview order (%s)", (_org, action, site) => {
  it("the setup card follows both action lists, so its arrival moves nothing below it", async () => {
    render(<Overview api={api(action, site)} />);
    const setup = (await screen.findByText(/Could not check your setup/)).closest(
      "p, section, div",
    );
    const recent = screen.getByRole("region", { name: "Recent actions" });
    const waiting = screen.getByRole("region", { name: "Waiting for approval" });
    if (setup === null) throw new Error("no setup line");
    for (const list of [waiting, recent])
      expect(list.compareDocumentPosition(setup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
