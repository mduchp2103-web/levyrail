import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import type { OnboardingSteps } from "../src/onboarding.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A } from "./fixtures.js";

/**
 * Get started when reads fail (dashboard states audit). The count of the checklist is of steps known
 * to be done, so a step that could not be checked is said under the list, with "Try again"; the
 * first-action step does not say "Waiting" while nothing is known. Two orgs: A has done nothing,
 * B every step.
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

const NONE: OnboardingSteps = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};
const ALL: OnboardingSteps = {
  agent_key: true,
  agent_called: true,
  sandbox_action: true,
  person_decided: true,
  chat_connected: true,
  policy_published: true,
};

/** `failures` reads fail first, then each org answers its own steps; `asked` records the reads. */
function twoOrgs(org: string, failures: number, failure: Error) {
  const asked: string[] = [];
  let left = failures;
  const api: SetupApi = {
    getOnboarding: () => {
      asked.push(`${org}:onboarding`);
      if (left > 0) {
        left -= 1;
        return Promise.reject(failure);
      }
      return Promise.resolve(org === ORG_B ? ALL : NONE);
    },
    listApiKeys: () => Promise.resolve({ data: [], next_cursor: null }),
    listChatIdentities: () => Promise.resolve({ identities: [] }),
    getPolicy: () => Promise.resolve({ version: null }),
  };
  return { api, asked };
}

const alert = () => screen.queryByRole("alert");
const progress = () => screen.getByTestId("setup-progress").textContent;

describe("the checklist when its reads fail", () => {
  it.each([
    ["a 500", new ApiProblem({ status: 500, code: "unknown" })],
    ["no answer", new TypeError("network")],
  ])("%s: says no step is known, and Try again reads again (org A then B)", async (_, failure) => {
    for (const [org, after] of [
      [ORG_A, "0 of 5 checked steps done."],
      [ORG_B, "5 of 5 checked steps done."],
    ] as const) {
      const reads = twoOrgs(org, 1, failure);
      render(<SetupChecklist api={reads.api} actionSeen={false} keyMade={false} />);
      await waitFor(() => {
        expect(alert()?.textContent).toMatch(
          /^Your setup could not be checked, so no step is known to be done or not done\./,
        );
      });
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => {
        expect(progress()).toBe(after);
      });
      expect(alert()).toBeNull();
      expect(reads.asked).toEqual([`${org}:onboarding`, `${org}:onboarding`]);
      cleanup();
    }
  });

  it("some steps unknown: says how many, beside the count of those known", async () => {
    const reads = twoOrgs(ORG_A, 0, new Error("unused"));
    const api: SetupApi = {
      ...reads.api,
      getOnboarding: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
      listApiKeys: () => Promise.reject(new TypeError("network")),
    };
    render(<SetupChecklist api={api} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(alert()?.textContent).toMatch(/^1 of 4 steps could not be checked\./);
    });
    expect(progress()).toBe("0 of 4 checked steps done.");
  });

  it("an unknown only the action watch can clear: no Try again, it says the page looks again", async () => {
    const reads = twoOrgs(ORG_A, 0, new Error("unused"));
    const api: SetupApi = {
      ...reads.api,
      getOnboarding: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    };
    render(<SetupChecklist api={api} actionSeen="unknown" keyMade={false} />);
    await waitFor(() => {
      expect(alert()?.textContent).toBe(
        "1 of 4 steps could not be checked. Looking again on its own…",
      );
    });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("Try again that fails again puts the focus on the new alert; one that works, on the heading", async () => {
    for (const [failures, target] of [
      [2, "alert"],
      [1, "heading"],
    ] as const) {
      const reads = twoOrgs(ORG_A, failures, new TypeError("network"));
      render(
        <main>
          <h1>Get started</h1>
          <SetupChecklist api={reads.api} actionSeen={false} keyMade={false} />
        </main>,
      );
      const button = await screen.findByRole("button", { name: "Try again" });
      button.focus();
      fireEvent.click(button);
      await waitFor(() => {
        expect(reads.asked).toHaveLength(2);
        expect(progress()).toMatch(/checked steps done\.$/);
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(
          target === "alert"
            ? screen.getByRole("alert")
            : screen.getByRole("heading", { level: 1 }),
        );
      });
      cleanup();
    }
  });

  it("after a switch from org A (failed) to org B (read), A's alert is gone and B's count shown", async () => {
    const a = twoOrgs(ORG_A, 1, new TypeError("network"));
    const view = render(<SetupChecklist api={a.api} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(alert()).not.toBeNull();
    });
    view.rerender(
      <SetupChecklist
        api={twoOrgs(ORG_B, 0, new Error("unused")).api}
        actionSeen={false}
        keyMade={false}
      />,
    );
    await waitFor(() => {
      expect(progress()).toBe("5 of 5 checked steps done.");
    });
    expect(alert()).toBeNull();
  });

  it("every step read: no alert, in either org", async () => {
    for (const org of [ORG_A, ORG_B]) {
      render(
        <SetupChecklist
          api={twoOrgs(org, 0, new Error("unused")).api}
          actionSeen={false}
          keyMade={false}
        />,
      );
      await waitFor(() => {
        expect(progress()).toMatch(/^[05] of 5 checked steps done\.$/);
      });
      expect(alert()).toBeNull();
      cleanup();
    }
  });
});

describe("the first-action step when the first look fails", () => {
  it.each([ORG_A, ORG_B])(
    "org %s: says nothing is known yet, then waits once a look succeeds",
    async (org) => {
      const account = createFakeAccountApi(twoAccounts());
      account.signInAs(org);
      let fail = true;
      const api = {
        listActions: (): Promise<ActionList> =>
          fail
            ? Promise.reject(new ApiProblem({ status: 503, code: "service_unavailable" }))
            : Promise.resolve({ data: [], next_cursor: null }),
        createApiKey: (body: Parameters<typeof account.createApiKey>[0]) =>
          account.createApiKey(body),
      };
      render(<Onboarding api={api} userId={USER_A} workspace="Sample workspace" pollMs={5} />);
      await screen.findByText("Could not check for actions yet. Looking again on its own…");
      expect(screen.queryByText("Waiting for your first action…")).toBeNull();
      fail = false;
      await screen.findByText("Waiting for your first action…");
      expect(screen.queryByText(/Could not check for actions yet/)).toBeNull();
    },
  );
});
