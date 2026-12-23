// IA v2 point 7: the Overview's setup card as Recommendations. Each step not done links to its
// exact section and can be dismissed; a dismissal is this person's, in this org, and can be undone.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { OnboardingSteps } from "../src/onboarding.js";
import { OverviewSetup } from "../src/OverviewSetup.js";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const none: OnboardingSteps = {
  agent_key: false,
  agent_called: false,
  sandbox_action: false,
  person_decided: false,
  chat_connected: false,
  policy_published: false,
};
const api = (s: OnboardingSteps) => ({ getOnboarding: () => Promise.resolve(s) });
const card = () => screen.findByRole("region", { name: "Set up Levyrail" });
const labels = (c: HTMLElement) =>
  within(c)
    .getAllByRole("listitem")
    .map((li) =>
      li.querySelector(".lr-checklist-label")?.textContent.replace(/^To do: |^Done: /, ""),
    );

describe.each([
  ["org-a", "u-a"],
  ["org-b", "u-b"],
])("Recommendations (org %s)", (org, user) => {
  const who = `${org}:${user}`;

  it("each step not done has its section's link and a named Dismiss button", async () => {
    render(<OverviewSetup api={api({ ...none, agent_key: true })} who={who} />);
    const c = await card();
    expect(
      within(c).getByRole("link", { name: "Start: Publish your policy" }).getAttribute("href"),
    ).toBe("/policies");
    expect(within(c).getAllByRole("button", { name: /^Dismiss: / })).toHaveLength(4);
  });

  it("a dismissed step leaves the card, stays gone on the next visit, and comes back on request", async () => {
    const first = render(<OverviewSetup api={api(none)} who={who} />);
    const c = await card();
    fireEvent.click(within(c).getByRole("button", { name: "Dismiss: Publish your policy" }));
    expect(labels(c)).not.toContain("Publish your policy");
    first.unmount();
    render(<OverviewSetup api={api(none)} who={who} />);
    const again = await card();
    expect(labels(again)).not.toContain("Publish your policy");
    fireEvent.click(screen.getByRole("button", { name: "Show 1 hidden step" }));
    expect(labels(again)).toContain("Publish your policy");
  });

  it("dismissing every step left keeps a way back; a done step is never offered for dismissal", async () => {
    render(
      <OverviewSetup
        api={api({
          ...none,
          agent_key: true,
          agent_called: true,
          person_decided: true,
          chat_connected: true,
        })}
        who={who}
      />,
    );
    const c = await card();
    expect(within(c).getAllByRole("button", { name: /^Dismiss: / })).toHaveLength(1);
    fireEvent.click(within(c).getByRole("button", { name: "Dismiss: Publish your policy" }));
    expect(screen.queryByRole("region", { name: "Set up Levyrail" })).toBeNull();
    const back = screen.getByRole("button", { name: "Show 1 hidden step" });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(labels(await card())).toContain("Publish your policy");
  });

  it("after a dismiss the focus goes to the next step's Dismiss, else the one before", async () => {
    render(<OverviewSetup api={api({ ...none, agent_key: true, agent_called: true })} who={who} />);
    const c = await card();
    fireEvent.click(
      within(c).getByRole("button", { name: "Dismiss: Approve or reject an action" }),
    );
    expect(document.activeElement).toBe(
      within(c).getByRole("button", { name: "Dismiss: Connect Telegram or Slack for approvals" }),
    );
    fireEvent.click(within(c).getByRole("button", { name: "Dismiss: Publish your policy" }));
    expect(document.activeElement).toBe(
      within(c).getByRole("button", { name: "Dismiss: Connect Telegram or Slack for approvals" }),
    );
  });
});

describe("whose dismissal", () => {
  it("one person's dismissal does not hide the step for another person or another org", async () => {
    const a = render(<OverviewSetup api={api(none)} who="org-a:u-a" />);
    fireEvent.click(
      within(await card()).getByRole("button", { name: "Dismiss: Publish your policy" }),
    );
    a.unmount();
    for (const other of ["org-a:u-b", "org-b:u-a"]) {
      const r = render(<OverviewSetup api={api(none)} who={other} />);
      expect(labels(await card())).toContain("Publish your policy");
      r.unmount();
    }
  });

  it("without a signed-in person there is nothing to dismiss", async () => {
    render(<OverviewSetup api={api(none)} />);
    expect(within(await card()).queryAllByRole("button", { name: /^Dismiss: / })).toEqual([]);
  });
});

describe("Dismiss styling", () => {
  // The global `button:hover:not(:disabled)` (0,2,1) fills a button with ink: the icon-only
  // Dismiss and the "Show hidden" link-button must win over it, or they turn into black blocks.
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  );
  it.each([
    ".overview-setup .overview-setup-dismiss:hover:not(:disabled)",
    ".overview-setup .overview-setup-show:hover:not(:disabled)",
  ])("%s outranks the global button hover", (selector) => {
    expect(css).toContain(`${selector} {`);
  });
});
