// The maintainer's path that needs no plan (8135868321; C9 row 3 of 8136297250, words 8137037674):
// under an empty Approvals queue, the first card is the verify path, "Check what your agent
// wrote", linking to Connections; the three cards that were there follow it, in their order.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";

afterEach(cleanup);

const empty = { listActions: () => Promise.resolve({ data: [], next_cursor: null }) };

describe.each(["a", "b"])("the first-run cards (org %s)", () => {
  it("start with the verify path, then the three that were there", async () => {
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    const region = screen.getByRole("region", { name: "What Levyrail does for your agents" });
    const cards = within(region).getAllByRole("listitem");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual([
      "Check what your agent wrote",
      "Approve before it runs",
      "Cap what your agents spend",
      "Pause every agent at once",
    ]);
    const first = cards[0] as HTMLElement;
    expect(first.textContent).toContain(
      "Connect Notion or a Shopify store. After your agent writes there, it calls verify; Levyrail reads the source and gives a receipt.",
    );
    expect(within(first).getByRole("link", { name: "Connect a source" }).getAttribute("href")).toBe(
      "/connections",
    );
    expect(first.textContent).not.toMatch(/sign/i);
  });
});
