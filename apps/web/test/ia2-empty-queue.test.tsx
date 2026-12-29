// IA v2 point 8, empty states (Render Webhooks pattern): the empty Approvals queue keeps its one
// sentence and its "New here?" hint, then shows what Levyrail is for in four use-case cards, one
// primary button and "Read the docs". The cards sit under the empty-state box, not in it.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

const empty = { listActions: () => Promise.resolve({ data: [], next_cursor: null }) };
const cases = () => screen.getByRole("region", { name: "What Levyrail does for your agents" });

describe("the empty Approvals queue", () => {
  it("four use-case cards, each with a heading, a line and one link to its page", async () => {
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    const region = cases();
    const cards = within(region).getAllByRole("listitem");
    expect(cards).toHaveLength(4);
    const links = cards.map((card) => {
      within(card).getByRole("heading", { level: 3 });
      const [link, ...more] = within(card).getAllByRole("link");
      expect(more).toEqual([]);
      return link?.getAttribute("href");
    });
    expect(links).toEqual(["/connections", "/start", "/budgets", "/settings/general"]);
    // Under the section's own h2, so the cards are not its siblings.
    within(region).getByRole("heading", { level: 2, name: "What Levyrail does for your agents" });
    expect(within(region).getAllByRole("heading", { level: 2 })).toHaveLength(1);
    // What /start does: the agent proposes and reports, a person approves (walk 18, C9 8040924184).
    within(cards[1] as HTMLElement).getByText(
      "Your agent proposes an action; a person approves that exact version; your agent reports what happened, and the receipt records it.",
    );
    // Each card's icon is decoration: the heading names the card.
    for (const card of cards)
      for (const svg of card.querySelectorAll("svg"))
        expect(svg.getAttribute("aria-hidden")).toBe("true");
  });

  it("one primary button, and Read the docs opens the quickstart in a new tab", async () => {
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    const region = cases();
    const primary = within(region).getByRole("link", { name: "Connect an agent" });
    expect(primary.getAttribute("href")).toBe("/install");
    expect(primary.classList.contains("lr-btn--primary")).toBe(true);
    expect(region.querySelectorAll(".lr-btn--primary")).toHaveLength(1);
    const docs = within(region).getByRole("link", { name: /Read the docs/ });
    expect(docs.getAttribute("href")).toBe("https://levyrail.com/docs-quickstart");
    expect(docs.getAttribute("target")).toBe("_blank");
    expect(docs.getAttribute("rel")).toBe("noopener noreferrer");
    expect(docs.textContent).toContain("opens in a new tab");
  });

  it("the cards stay outside the pinned empty-state box (one drawing in it)", async () => {
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    const box = screen.getByText("No actions.").closest(".empty-state");
    expect(box?.contains(cases())).toBe(false);
  });

  it("a filter that finds nothing is not a new workspace: no cards", async () => {
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    fireEvent.change(screen.getByRole("combobox", { name: "State" }), {
      target: { value: "REJECTED" },
    });
    await screen.findByText("No actions.");
    expect(screen.queryByRole("region", { name: "What Levyrail does for your agents" })).toBeNull();
  });

  it.each([ORG_A, ORG_B])("org %s with pending actions: a list, no cards", async (org) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    render(<ActionQueue api={fake} />);
    await screen.findAllByRole("link", { name: "Publish a WordPress post" });
    expect(screen.queryByRole("region", { name: "What Levyrail does for your agents" })).toBeNull();
    if (org === ORG_A) screen.getByText(SITE_A, { selector: "td" });
  });
});

describe("the docs link on a narrow phone", () => {
  it("wraps under the button below 400px instead of squeezing it", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /@media \(max-width: 399px\) \{\s*\.first-run-actions a\.go \{\s*flex-basis: 100%;/,
    );
  });
});
