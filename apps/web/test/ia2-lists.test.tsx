// IA v2 point 6, lists: the whole row opens the action, and a time reads as relative words with
// the exact instant kept. The row is opened by its one link, stretched over the row (styles.css),
// so a keyboard still meets one link per row and nothing else becomes focusable.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { Activity } from "../src/Activity.js";
import { OverviewActions } from "../src/OverviewActions.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, SITE_A, SITE_B, action } from "./fixtures.js";

afterEach(cleanup);

const rowsOf = (id: string, site: string, hash: string) => ({
  listActions: () => Promise.resolve({ data: [action(id, site, hash).status], next_cursor: null }),
});

describe.each([
  ["org A", ACTION_A1, SITE_A, HASH_A],
  ["org B", ACTION_B1, SITE_B, HASH_B],
])("%s", (_org, id, site, hash) => {
  it("Approvals: the row's one link is the row link, and the offer's end is a <time>", async () => {
    render(<ActionQueue api={rowsOf(id, site, hash)} />);
    const link = await screen.findByRole("link", { name: "Publish a WordPress post" });
    expect(link.hasAttribute("data-row-link")).toBe(true);
    expect(link.getAttribute("href")).toBe(`/actions/${id}`);
    const row = link.closest("tr");
    if (row === null) throw new Error("no row");
    expect(within(row).getAllByRole("link")).toHaveLength(1);
    const time = row.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe("2026-12-24T00:00:00Z");
    expect(row.textContent).not.toContain("2026-12-24T00:00:00Z");
  });

  it("Activity: the row's one link is the row link", async () => {
    render(<Activity api={rowsOf(id, site, hash)} />);
    const link = await screen.findByRole("link", { name: "cms.publish_post" });
    expect(link.hasAttribute("data-row-link")).toBe(true);
    const row = link.closest("tr");
    if (row === null) throw new Error("no row");
    expect(within(row).getAllByRole("link")).toHaveLength(1);
  });

  it("Overview lists: the row's one link is the row link", async () => {
    render(
      <OverviewActions
        api={rowsOf(id, site, hash)}
        title="Recent actions"
        query={{}}
        limit={5}
        allHref="/activity"
        empty="No actions yet."
      />,
    );
    const link = await screen.findByRole("link", { name: "Publish a WordPress post" });
    expect(link.hasAttribute("data-row-link")).toBe(true);
  });
});

describe("the stretched row link", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  );
  it("covers its row, which is its positioned ancestor", () => {
    expect(css).toMatch(/tr:has\(a\[data-row-link\]\) \{[^}]*position: relative;/);
    expect(css).toMatch(
      /a\[data-row-link\]::after \{[^}]*content: "";[^}]*position: absolute;[^}]*inset: 0;/,
    );
  });
  it("is not cut to its own cell: a phone card's cell (table.cards td, position: relative) is static", () => {
    // Without this the overlay covers only the first line of a card on a phone.
    expect(css).toMatch(
      /tr:has\(a\[data-row-link\]\) > td:has\(> a\[data-row-link\]\) \{[^}]*position: static;/,
    );
  });
  it("paints above a phone card's positioned cells, and leaves a time's exact-time hover usable", () => {
    expect(css).toMatch(/a\[data-row-link\]::after \{[^}]*z-index: 1;/);
    expect(css).toMatch(
      /tr:has\(a\[data-row-link\]\) time \{[^}]*position: relative;[^}]*z-index: 2;/,
    );
  });
  it("keeps a visible focus ring on the whole row", () => {
    expect(css).toMatch(
      /tr:has\(a\[data-row-link\]:focus-visible\) \{[^}]*outline: 2px solid var\(--lr-color-focus\);/,
    );
  });
});
