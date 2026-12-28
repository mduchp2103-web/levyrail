import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { KillSwitchStatus } from "../src/planned-account.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Round 7, R7-12c (C12, ops #2 8134266939): with every agent paused (in another tab), an approved
 * action still read "Approved. Waiting for the agent to run it." Nothing runs until a person
 * resumes the agents, so the page now says so, from the kill switch read with the action. Two
 * orgs, each with its own switch; a switch that cannot be read changes nothing.
 */
afterEach(cleanup);

const ORGS = [
  [ORG_A, ACTION_A1, 0],
  [ORG_B, ACTION_B1, 1],
] as const;

const PAUSED = "Approved. All agents are paused, so it can run only after they are resumed.";
const WAITING = "Approved. Waiting for the agent to run it.";

const switchOf = (org: "on" | "off", global: "on" | "off" = "off"): KillSwitchStatus => ({
  org: { state: org, since: org === "on" ? "2026-12-28T00:00:00Z" : null },
  api_keys: [],
  global: { state: global },
});

function approved(index: number) {
  const orgs = twoOrgs();
  const a = orgs[index]?.actions[0];
  if (!a) throw new Error("fixture");
  Object.assign(a.status, {
    expires_at: "2099-01-01T00:00:00Z",
    status: { authorization: "AUTHORIZED", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
  });
  a.approval = {
    action_id: a.status.action_id,
    decision: "approve",
    snapshot_hash: a.status.snapshot_hash,
    approver: { user_id: orgs[index]?.session.user.id ?? "", display_name: "Anna" },
    decided_at: "2026-12-27T10:00:00Z",
  };
  return orgs;
}

function open(org: string, id: string, index: number, read: () => Promise<KillSwitchStatus>) {
  const fake = createFakeApi(approved(index));
  fake.signInAs(org);
  render(<ActionDetail api={{ ...fake, getKillSwitch: read }} id={id} />);
}

describe.each(ORGS)("R7-12c: approved while paused (org %s)", (org, id, index) => {
  it("the org's agents paused: says it runs only after they are resumed", async () => {
    open(org, id, index, () => Promise.resolve(switchOf("on")));
    expect(await screen.findByText(PAUSED)).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("every agent paused by the operator (global): the same", async () => {
    open(org, id, index, () => Promise.resolve(switchOf("off", "on")));
    expect(await screen.findByText(PAUSED)).toBeTruthy();
  });

  it("running: waiting for the agent, as before", async () => {
    open(org, id, index, () => Promise.resolve(switchOf("off")));
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(screen.queryByText(PAUSED)).toBeNull();
  });

  it("a switch that cannot be read claims nothing new", async () => {
    open(org, id, index, () => Promise.reject(new TypeError("Failed to fetch")));
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(screen.queryByText(PAUSED)).toBeNull();
  });
});
