// C12's two nits on #2794 (ops #5 8151203646), on Settings › General's pause card:
// 1. Just after a resume, "Agents are no longer paused." and "Agents not paused." stood one above
//    the other. The confirmation is still said in the status region, but no longer drawn: the
//    card's own line already shows the new state.
// 2. "Resume agents" was drawn in the accent, as "Pause all agents" is. Resuming is the calm way
//    back, so it takes the kit's secondary button; pausing keeps the accent.
// Two workspaces.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const reason = () => screen.getByLabelText<HTMLInputElement>(/^Reason/);

async function press(name: string) {
  const b = await screen.findByRole("button", { name });
  fireEvent.change(reason(), { target: { value: "test" } });
  fireEvent.click(b);
}

describe.each([
  ["a", ORG_A],
  ["b", ORG_B],
])("the pause card (workspace %s)", (_n, org) => {
  function show() {
    const api = createFakeAccountApi(twoAccounts());
    api.signInAs(org);
    render(<UsageAndSwitch api={api} />);
  }

  it("says a stored change in the status region, without drawing it beside the state line", async () => {
    show();
    await press("Pause all agents");
    const said = await screen.findByText("All agents are now paused.");
    expect(said.getAttribute("role")).toBe("status");
    expect(said.classList.contains("lr-visually-hidden")).toBe(true);
    await press("Resume agents");
    await screen.findByText("Agents are no longer paused.");
    expect(screen.getByTestId("org-switch").textContent).toBe("Agents not paused.");
    expect(
      screen.getByText("Agents are no longer paused.").classList.contains("lr-visually-hidden"),
    ).toBe(true);
  });

  it("draws Resume as a secondary button and Pause in the accent", async () => {
    show();
    const pause = await screen.findByRole("button", { name: "Pause all agents" });
    expect(pause.classList.contains("lr-btn--secondary")).toBe(false);
    // C12's nit on #2833: both are the kit's buttons, so the form keeps its height.
    expect(pause.classList.contains("lr-btn--primary")).toBe(true);
    await press("Pause all agents");
    const resume = await screen.findByRole("button", { name: "Resume agents" });
    expect(resume.classList.contains("lr-btn")).toBe(true);
    expect(resume.classList.contains("lr-btn--secondary")).toBe(true);
  });
});
