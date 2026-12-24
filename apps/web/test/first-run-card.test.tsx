import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";

afterEach(cleanup);

// Walk 18 finding 7 (C9 8040924184): the first card under an empty Approvals queue links to /start,
// which proposes an action the agent carries out and reports. It no longer promises a publish that
// /start does not do.
const empty = { listActions: () => Promise.resolve({ data: [], next_cursor: null }) };

describe("the first-run card for /start", () => {
  it("is titled for approving before it runs and says nothing about publishing", async () => {
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    const region = screen.getByRole("region", { name: "What Levyrail does for your agents" });
    const card = within(region).getAllByRole("listitem")[0] as HTMLElement;
    within(card).getByRole("heading", { name: "Approve before it runs" });
    expect(
      within(card).getByRole("link", { name: "Propose a first action" }).getAttribute("href"),
    ).toBe("/start");
    expect(card.textContent).not.toMatch(/publish|WordPress|reads it back/i);
  });
});
