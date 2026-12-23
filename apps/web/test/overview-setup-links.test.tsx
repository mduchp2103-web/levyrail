// First-user walk (desktop, 23/12): links that led nowhere. The Overview's "See all" links and the
// setup step "Approve or reject an action" went to "/" (the Overview again); the step "Your agent
// proposes its first action" went to /install even where one-click install is not available,
// which sends the person straight back to /start. Each link now leads to the page that does it.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OnboardingSteps } from "../src/onboarding.js";
import { Overview } from "../src/Overview.js";
import { OverviewSetup } from "../src/OverviewSetup.js";
import { type SetupApi, SetupChecklist } from "../src/SetupChecklist.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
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
/** Every read stays out, except the setup steps: none done. */
const pending = new Proxy(
  { getOnboarding: () => Promise.resolve(NONE) },
  {
    get: (t, k) => (k in t ? t[k as keyof typeof t] : () => new Promise<never>(() => undefined)),
  },
) as unknown as Parameters<typeof Overview>[0]["api"];

const hrefOf = (el: HTMLElement) => el.getAttribute("href");

describe.each([
  ["org-a", "u-a"],
  ["org-b", "u-b"],
])("the Overview (org %s)", (org, user) => {
  it("with Activity off (as deployed), both 'See all' lead to Approvals, a routed page", () => {
    vi.stubEnv("VITE_ACTIVITY", "");
    render(<Overview api={pending} who={`${org}:${user}`} />);
    const recent = screen.getByRole("heading", { name: "Recent actions" }).closest("section");
    if (!recent) throw new Error("card");
    expect(hrefOf(within(recent).getByRole("link", { name: "See all" }))).toBe("/approvals");
  });

  it("'See all' leads to Approvals and to Activity, not back to the Overview", () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    render(<Overview api={pending} who={`${org}:${user}`} />);
    const waiting = screen
      .getByRole("heading", { name: "Waiting for approval" })
      .closest("section");
    const recent = screen.getByRole("heading", { name: "Recent actions" }).closest("section");
    if (!waiting || !recent) throw new Error("cards");
    expect(hrefOf(within(waiting).getByRole("link", { name: "See all" }))).toBe("/approvals");
    expect(hrefOf(within(recent).getByRole("link", { name: "See all" }))).toBe("/activity");
  });

  it("the setup card's steps lead to the page that does each", async () => {
    render(
      <OverviewSetup api={{ getOnboarding: () => Promise.resolve(NONE) }} who={`${org}:${user}`} />,
    );
    const c = await screen.findByRole("region", { name: "Set up Levyrail" });
    expect(
      hrefOf(within(c).getByRole("link", { name: "Start: Approve or reject an action" })),
    ).toBe("/approvals");
    // No one-click install in this build (VITE_MCP_URL unset): the first action is on /start.
    expect(
      hrefOf(within(c).getByRole("link", { name: "Start: Your agent proposes its first action" })),
    ).toBe("/start");
  });
});

describe("the setup checklist on /start", () => {
  const api: SetupApi = {
    getOnboarding: () => Promise.resolve(NONE),
    listApiKeys: () => Promise.resolve({ data: [], next_cursor: null }),
    listChatIdentities: () => Promise.resolve({ identities: [] }),
    getPolicy: () => new Promise<never>(() => undefined),
    listActions: () => Promise.resolve({ data: [], next_cursor: null }),
  } as unknown as SetupApi;

  it("'Approve or reject' leads to Approvals; the first action, on this page, is no link back to it", async () => {
    render(<SetupChecklist api={api} actionSeen={false} keyMade={false} />);
    const decide = await screen.findByTestId("setup-decide");
    expect(hrefOf(within(decide).getByRole("link"))).toBe("/approvals");
    const action = screen.getByTestId("setup-action");
    expect(within(action).queryByRole("link")).toBeNull();
    expect(action.textContent).toContain("Your agent proposes its first action");
  });
});
