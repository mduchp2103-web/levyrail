import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import type { KillSwitchStatus } from "../src/planned-account.js";
import { ReadCache, ReadCacheProvider } from "../src/read-cache.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * C7's nit on #2696 (R7-12c): a kept copy, which may be stale, never says the agents are paused,
 * and does not read the switch: only a fresh read of an action waiting for its agent does. The
 * second visit's reads are held, so only the kept copy is drawn. Two orgs.
 */
afterEach(cleanup);

const PAUSED = /All agents are paused/;
const PAUSED_SWITCH: KillSwitchStatus = {
  org: { state: "on", since: "2026-12-28T00:00:00Z" },
  api_keys: [],
  global: { state: "off" },
};

function approvedOrgs(index: number) {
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

describe("R7-12c: a kept copy claims nothing about the switch", () => {
  it.each([
    [ORG_A, ACTION_A1, 0],
    [ORG_B, ACTION_B1, 1],
  ])("org %s", async (org, id, index) => {
    const fake = createFakeApi(approvedOrgs(index));
    fake.signInAs(org);
    const cache = new ReadCache();
    // First visit, the agents running: the action is kept for the next visit.
    const first = render(
      <ReadCacheProvider cache={cache}>
        <ActionDetail
          api={{
            ...fake,
            getKillSwitch: () =>
              Promise.resolve({ ...PAUSED_SWITCH, org: { state: "off", since: null } }),
          }}
          id={id}
        />
      </ReadCacheProvider>,
    );
    await screen.findByText("Approved. Waiting for the agent to run it.");
    first.unmount();
    // Second visit: the fresh reads never answer, the switch is now on.
    let reads = 0;
    render(
      <ReadCacheProvider cache={cache}>
        <ActionDetail
          api={{
            ...fake,
            getAction: () => new Promise(() => undefined),
            getKillSwitch: () => {
              reads++;
              return Promise.resolve(PAUSED_SWITCH);
            },
          }}
          id={id}
        />
      </ReadCacheProvider>,
    );
    expect(await screen.findByText("Checking for changes…")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(PAUSED)).toBeNull();
    expect(reads).toBe(0);
  });
});
