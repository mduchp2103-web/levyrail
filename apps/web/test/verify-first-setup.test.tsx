// The maintainer's path that needs no plan (8135868321; C9 row 1 of 8136297250): the Overview's
// setup card starts with a source that verify can read, "Connect Notion", to /connections. It is
// ticked from the connector list: one live Notion account (C9 8137410799: no Shopify until the
// dashboard can connect it). Another
// provider, a revoked account or a failed read ticks nothing. A first check gets no step: nothing
// can tick it (verify writes no action; §4.17 has no key). Without the connector read, the card is
// as before. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { OnboardingSteps } from "../src/onboarding.js";
import { OverviewSetup } from "../src/OverviewSetup.js";

afterEach(cleanup);

const none: OnboardingSteps = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};
const all = Object.fromEntries(Object.keys(none).map((k) => [k, true])) as OnboardingSteps;
const SOURCE = "Connect Notion";
const acct = (org: string, provider: string, revoked: string | null = null) => ({
  id: `00000000-0000-4000-8000-0000000000${org}1`,
  provider,
  label: `${provider} of ${org}`,
  host: null,
  created_at: "2026-12-01T10:00:00Z",
  revoked_at: revoked,
});
type Acct = ReturnType<typeof acct>;
const api = (steps: OnboardingSteps, sources: readonly Acct[] | Error) => ({
  getOnboarding: () => Promise.resolve(steps),
  listConnectorAccounts: () =>
    sources instanceof Error
      ? Promise.reject(sources)
      : Promise.resolve({ data: sources, more: false }),
});
const firstStep = async () => {
  const list = await screen.findByRole("list");
  return within(list).getAllByRole("listitem")[0] as HTMLElement;
};

describe.each(["a", "b"])("the setup card's source step (org %s)", (org) => {
  it("comes first, links to Connections, and is not done without a source", async () => {
    render(<OverviewSetup api={api(none, [])} />);
    const first = await firstStep();
    expect(first.textContent).toContain(SOURCE);
    expect(within(first).getByRole("link").getAttribute("href")).toBe("/connections");
    expect(await screen.findByText("0 of 6 done")).toBeTruthy();
  });

  it.each([
    ["a live Notion account", [acct(org, "notion")], "1 of 6 done"],
    ["only Shopify, which the dashboard cannot connect", [acct(org, "shopify")], "0 of 6 done"],
    ["only Mailchimp", [acct(org, "mailchimp")], "0 of 6 done"],
    ["a revoked Notion account", [acct(org, "notion", "2026-12-02T10:00:00Z")], "0 of 6 done"],
    ["a failed read", new Error("down"), "0 of 6 done"],
  ] as const)("%s", async (_what, sources, count) => {
    render(<OverviewSetup api={api(none, sources)} />);
    expect(await screen.findByText(count)).toBeTruthy();
  });

  it("every other step done but no source: the card stays, for that step", async () => {
    render(<OverviewSetup api={api(all, [])} />);
    expect(await screen.findByText("5 of 6 done")).toBeTruthy();
    expect((await firstStep()).textContent).toContain(SOURCE);
  });

  it("every step done and a source: the card goes", async () => {
    const { container } = render(<OverviewSetup api={api(all, [acct(org, "notion")])} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
  });
});
