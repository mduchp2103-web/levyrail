import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { OnboardingSteps } from "../src/onboarding.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";

/**
 * A failure of org A's `GET /v1/onboarding` that arrives after the page moved to org B changes
 * nothing on B's checklist: no fallback reads, no "Could not check" (C7 on #1397).
 */
afterEach(cleanup);

const ORG_A = "00000000-0000-4000-8000-0000000000a1";
const ORG_B = "00000000-0000-4000-8000-0000000000b1";
const NONE: OnboardingSteps = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};
const STEPS = ["key", "action", "decide", "chat", "policy"] as const;
const state = (step: string) => screen.getByTestId(`setup-${step}`).getAttribute("data-state");
const progress = () => screen.getByTestId("setup-progress").textContent;

describe("a late failure of the previous org", () => {
  it.each([
    ["404", new ApiProblem({ status: 404, code: "not_found" })],
    ["500", new ApiProblem({ status: 500, code: "unknown" })],
  ])("org A's late %s leaves org B's steps as B's answer set them", async (_name, failure) => {
    let org = ORG_A;
    const asked: string[] = [];
    let failA: (err: unknown) => void = () => undefined;
    const record = <T,>(name: string, value: T) => {
      asked.push(`${org}:${name}`);
      return Promise.resolve(value);
    };
    const api: SetupApi = {
      getOnboarding: () => {
        asked.push(`${org}:onboarding`);
        return org === ORG_A
          ? new Promise<OnboardingSteps>((_resolve, reject) => {
              failA = reject;
            })
          : Promise.resolve(NONE);
      },
      listApiKeys: () => record("keys", { data: [], next_cursor: null }),
      listChatIdentities: () => record("chat", { identities: [] }),
      getPolicy: () => record("policy", { version: null }),
    };
    const { rerender } = render(<SetupChecklist api={api} actionSeen={false} keyMade={false} />);
    org = ORG_B;
    rerender(<SetupChecklist api={{ ...api }} actionSeen={false} keyMade={false} />);
    await waitFor(() => {
      expect(progress()).toBe("0 of 5 checked steps done.");
    });

    await act(async () => {
      failA(failure);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (const step of STEPS) expect(state(step)).toBe("todo");
    expect(progress()).toBe("0 of 5 checked steps done.");
    expect(asked).toEqual([`${ORG_A}:onboarding`, `${ORG_B}:onboarding`]);
  });
});
