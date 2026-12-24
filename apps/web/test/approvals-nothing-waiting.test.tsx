// Second first-user walk (23/12): after the last pending action is approved, Approvals showed
// "No actions." with "New here?" and the first-run cards, in a workspace with four actions, while
// the Overview said "Nothing is waiting for a decision." The empty pending view now asks once
// whether the workspace has any action: if it has, it says nothing is waiting, like the Overview;
// only a workspace with none (or a check that fails) shows the way in.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import type { ActionListQuery } from "../src/planned.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const CARDS = { name: "What Levyrail does for your agents" } as const;

/** Both orgs with every action decided: nothing pending, the workspace not new. */
function decided() {
  const orgs = twoOrgs();
  for (const o of orgs)
    for (const a of o.actions)
      Object.assign(a.status, { status: { ...a.status.status, authorization: "AUTHORIZED" } });
  return orgs;
}

describe.each([ORG_A, ORG_B])("Approvals with nothing pending (org %s)", (org) => {
  it("in a workspace with actions: 'Nothing is waiting for a decision.', no first-run way in", async () => {
    const fake = createFakeApi(decided());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    await screen.findByText("Nothing is waiting for a decision.");
    expect(screen.queryByText("No actions.")).toBeNull();
    expect(screen.queryByText(/New here\?/)).toBeNull();
    expect(screen.queryByRole("region", CARDS)).toBeNull();
  });
});

describe("the check of the workspace", () => {
  it("a workspace with no action at all keeps the way in", async () => {
    const asked: (ActionListQuery | undefined)[] = [];
    const api = {
      listActions: (q?: ActionListQuery) => {
        asked.push(q);
        return Promise.resolve({ data: [], next_cursor: null });
      },
    };
    render(<ActionQueue api={api} />);
    await screen.findByText("No actions.");
    screen.getByText(/New here\?/);
    screen.getByRole("region", CARDS);
    // One check, of any state, one row: never the whole list.
    expect(asked.filter((q) => q?.authorization_status === undefined)).toEqual([{ limit: 1 }]);
  });

  it("a check that fails keeps the way in, as before", async () => {
    const api = {
      listActions: (q?: ActionListQuery) =>
        q?.authorization_status === undefined
          ? Promise.reject(new Error("network"))
          : Promise.resolve({ data: [], next_cursor: null }),
    };
    render(<ActionQueue api={api} />);
    await screen.findByText("No actions.");
    screen.getByText(/New here\?/);
  });
});
