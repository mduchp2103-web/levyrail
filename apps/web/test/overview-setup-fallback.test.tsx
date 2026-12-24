// An API without `GET /v1/onboarding` (§4.17) answers 404: the Overview then reads the setup the
// way /start does (its key, chat, policy reads and the action list), so both pages agree. Any other
// failure still says "Could not check your setup". Two orgs, each read for the org signed in.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import type { ChatIdentity } from "../src/notifications.js";
import { OverviewSetup } from "../src/OverviewSetup.js";
import type { PolicyVersion } from "../src/policy.js";
import { SetupChecklist } from "../src/SetupChecklist.js";
import { twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, ORG_A, ORG_B, SITE_A } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

const LIVE: ChatIdentity = {
  id: "00000000-0000-4000-8000-0000000000c1",
  provider: "telegram",
  destination_label: "@anna",
  state: "live",
  linked_at: "2026-12-01T09:00:00Z",
  revoked_at: null,
};
const ROW = {
  action_id: ACTION_A1,
  type: "wordpress.update_post",
  site_id: SITE_A,
  status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
} as ActionStatus;

/**
 * A: no agent key, one action, no live chat account, the default policy (1 of 4 checked steps).
 * B: an agent key, no action, a live Telegram account, the default policy (2 of 4).
 */
function orgApi(org: string, onboarding: () => Promise<never>, failing?: string) {
  const account = createFakeAccountApi(twoAccounts());
  account.signInAs(org);
  const asked: string[] = [];
  const read = <T,>(name: string, value: () => T | Promise<T>): Promise<T> => {
    asked.push(name);
    return name === failing ? Promise.reject(new Error("unreachable")) : Promise.resolve(value());
  };
  const api = {
    getOnboarding: onboarding,
    listApiKeys: (cursor?: string) => read("keys", () => account.listApiKeys(cursor)),
    listChatIdentities: () =>
      read("chat", () => ({
        identities: org === ORG_B ? [LIVE] : [{ ...LIVE, state: "revoked" as const }],
      })),
    getPolicy: () => read("policy", (): PolicyVersion => ({ version: 1 }) as PolicyVersion),
    listActions: () =>
      read("actions", () => ({ data: org === ORG_A ? [ROW] : [], next_cursor: null })),
  };
  return { api, asked, hasAction: org === ORG_A };
}

const notServed = () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));

describe.each([
  [ORG_A, 1],
  [ORG_B, 2],
])("Overview setup on an API without onboarding (%s)", (org, done) => {
  it("a 404 gives the same done count as /start's fallback, never 'Could not check'", async () => {
    const start = orgApi(org, notServed);
    const view = render(
      <SetupChecklist api={start.api} actionSeen={start.hasAction} keyMade={false} />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("setup-progress").textContent).toBe(
        `${String(done)} of 4 checked steps done.`,
      );
    });
    view.unmount();

    const overview = orgApi(org, notServed);
    render(<OverviewSetup api={overview.api} />);
    expect(await screen.findByText(`${String(done)} of 4 done`)).toBeTruthy();
    expect(screen.queryByText(/Could not check your setup/)).toBeNull();
    // The decision is not tracked without §4.17, as on /start.
    expect(screen.queryByText("Approve or reject an action")).toBeNull();
  });

  it("a 404 and a failed fallback read says it could not check, with no ticks", async () => {
    const overview = orgApi(org, notServed, "chat");
    render(<OverviewSetup api={overview.api} />);
    expect(await screen.findByText(/Could not check your setup/)).toBeTruthy();
    expect(screen.queryByText(/of \d done/)).toBeNull();
  });

  it.each([
    ["a 500", () => Promise.reject(new ApiProblem({ status: 500, code: "internal_error" }))],
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("%s still says 'Could not check your setup' and reads nothing else", async (_name, fail) => {
    const overview = orgApi(org, fail);
    render(<OverviewSetup api={overview.api} />);
    expect(await screen.findByText(/Could not check your setup/)).toBeTruthy();
    expect(screen.queryByText(/of \d done/)).toBeNull();
    expect(overview.asked).toEqual([]);
  });

  it("a 404 on an API without the fallback reads shows no card at all (C7 S1 on #2041)", async () => {
    let asked = false;
    const api = {
      getOnboarding: () => {
        asked = true;
        return notServed();
      },
    };
    const { container } = render(<OverviewSetup api={api} />);
    await waitFor(() => {
      expect(asked).toBe(true);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByText(/Could not check your setup/)).toBeNull();
    expect(screen.queryByText(/of \d done/)).toBeNull();
    expect(container.textContent).toBe("");
  });
});
