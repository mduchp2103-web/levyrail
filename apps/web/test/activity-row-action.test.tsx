// Walk 7, W7-2: an Activity row opens the action's page, where a pending action is decided and a
// finished one links its receipt; never the receipt directly. Activity itself decides nothing. Two
// workspaces, a pending and a finished row each.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/Activity.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_A2, ACTION_B1, SITE_A, SITE_B } from "./fixtures.js";

/** A second, finished action of workspace B (the fixtures have one). */
const ACTION_B2 = "00000000-0000-4000-8000-000000000b02";

afterEach(cleanup);

const row = (
  id: string,
  site: string,
  type: string,
  status: [string, string, string],
): ActionStatus =>
  ({
    action_id: id,
    type,
    site_id: site,
    sandbox: false,
    execution_mode: "managed",
    status: { authorization: status[0], execution: status[1], verification: status[2] },
    evidence_level: null,
    closed_at: null,
  }) as ActionStatus;

describe.each([
  ["A", ACTION_A1, ACTION_A2, SITE_A],
  ["B", ACTION_B1, ACTION_B2, SITE_B],
])("Activity rows in workspace %s", (_org, pending, done, site) => {
  it("each row, pending or finished, opens the action's page", async () => {
    const list = {
      listActions: () =>
        Promise.resolve({
          data: [
            row(pending, site, "cms.publish_post", ["PENDING", "NOT_STARTED", "NOT_CHECKED"]),
            row(done, site, "wordpress.update_post", ["AUTHORIZED", "SUCCEEDED", "VERIFIED"]),
          ],
          next_cursor: null,
        }),
    };
    render(<Activity api={list} />);
    const hrefs = [
      (await screen.findByRole("link", { name: "cms.publish_post" })).getAttribute("href"),
      screen.getByRole("link", { name: "wordpress.update_post" }).getAttribute("href"),
    ];
    expect(hrefs).toEqual([`/actions/${pending}`, `/actions/${done}`]);
    expect(hrefs.some((h) => h?.endsWith("/receipt"))).toBe(false);
    expect(screen.queryByRole("button", { name: /approve|reject/i })).toBeNull();
  });
});
