import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { OnboardingSteps } from "../src/onboarding.js";
import { OverviewSetup } from "../src/OverviewSetup.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const none: OnboardingSteps = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};
const api = (s: OnboardingSteps | Error) => ({
  getOnboarding: () => (s instanceof Error ? Promise.reject(s) : Promise.resolve(s)),
});

describe("Overview setup card", () => {
  it.each([
    [ORG_A, { ...none, agent_key: true }, "1 of 5 done"],
    [ORG_B, { ...none, agent_key: true, agent_called: true, person_decided: true }, "3 of 5 done"],
  ])("org %s: ticks only what its own onboarding read says", async (_org, steps, count) => {
    render(<OverviewSetup api={api(steps)} />);
    expect(await screen.findByText(count)).toBeTruthy();
    screen.getByRole("heading", { name: "Set up Levyrail" });
  });

  it("a failed read ticks nothing and points to the steps page", async () => {
    render(<OverviewSetup api={api(new Error("x"))} />);
    expect(await screen.findByText(/Could not check your setup/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "See the steps" }).getAttribute("href")).toBe("/start");
    expect(screen.queryByText(/of 5 done/)).toBeNull();
  });

  it("goes away once every step is done", async () => {
    const all = Object.fromEntries(Object.keys(none).map((k) => [k, true])) as OnboardingSteps;
    const { container } = render(<OverviewSetup api={api(all)} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(container.textContent).toBe("");
  });
});
