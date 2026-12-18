import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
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
  }) as ActionStatus;

function api(action: string, site: string, onboardingFails: boolean) {
  return {
    verifiedRates: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    listActions: () => Promise.resolve({ data: [row(action, site)], next_cursor: null }),
    getBudget: () => Promise.reject(new Error("no budget")),
    getOnboarding: () =>
      onboardingFails
        ? Promise.reject(new Error("down"))
        : Promise.resolve({
            agent_key: true,
            agent_called: false,
            sandbox_action: false,
            person_decided: false,
            chat_connected: false,
            policy_published: false,
          }),
  };
}

describe("Overview page", () => {
  it.each([
    [ORG_A, ACTION_A1, SITE_A, false],
    [ORG_B, ACTION_B1, SITE_B, true],
  ])("org %s: every part stands on its own read", async (_org, action, site, onboardingFails) => {
    render(<Overview api={api(action, site, onboardingFails)} />);
    screen.getByRole("heading", { level: 1, name: "Overview" });
    const waiting = await screen.findByRole("region", { name: "Waiting for approval" });
    const link = await within(waiting).findByRole("link", { name: "wordpress.update_post" });
    expect(link.getAttribute("href")).toBe(`/actions/${action}`);
    within(screen.getByRole("group", { name: "Spent" })).getByText("—");
    expect(
      await within(screen.getByRole("group", { name: "Waiting for you" })).findByText("1"),
    ).toBeTruthy();
    if (onboardingFails) await screen.findByText(/Could not check your setup/);
    else await screen.findByText("1 of 5 done");
  });
});
