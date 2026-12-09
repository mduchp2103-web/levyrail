// Designed empty states (dashboard design pass, item 2): an empty list shows a small drawing that
// assistive technology never reads, the approved words unchanged in the same paragraph, and the
// page's way forward still reachable. Where tenant data is involved (API keys), two workspaces:
// only the empty one shows it; the work queue and budget cases use an empty stub.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { ApiProblem } from "../src/api.js";
import { Budget } from "../src/Budget.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { createFakeApi } from "../src/fake-api.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, SITE_A, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** The empty state around a line of text, and checks of its drawing. */
function emptyStateOf(text: string) {
  const line = screen.getByText(text);
  expect(line.tagName).toBe("P");
  expect(line.textContent).toBe(text);
  const box = line.closest(".empty-state");
  expect(box).not.toBeNull();
  const art = (box as HTMLElement).querySelectorAll("svg");
  expect(art).toHaveLength(1);
  expect(art[0]?.getAttribute("aria-hidden")).toBe("true");
  expect(art[0]?.getAttribute("focusable")).toBe("false");
  // Decoration only: no title, no text, nothing that can take the focus.
  expect(art[0]?.querySelector("title, text, a, [tabindex]")).toBeNull();
  return box as HTMLElement;
}

describe("designed empty states", () => {
  it("work queue: the empty workspace shows the drawing, the same words and the way in", async () => {
    const empty = { listActions: () => Promise.resolve({ data: [], next_cursor: null }) };
    render(<ActionQueue api={empty} />);
    await screen.findByText("No actions.");
    const box = emptyStateOf("No actions.");
    const hint = within(box)
      .getByText(/New here\?/)
      .closest("p");
    expect(hint?.textContent).toBe(
      "New here? Get started: create an agent key and propose a first action.",
    );
    expect(within(box).getByRole("link", { name: "Get started" }).getAttribute("href")).toBe(
      "/start",
    );
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    cleanup();

    // The other workspace has a pending action: a list, no empty state.
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(ORG_A);
    render(<ActionQueue api={fake} />);
    await screen.findByText(SITE_A, { selector: "td" });
    expect(document.querySelector(".empty-state")).toBeNull();
    expect(document.querySelector("svg")).toBeNull();
  });

  it("API keys: the workspace without keys shows the drawing, and Create key stays reachable", async () => {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 2 });
    fake.signInAs(ORG_A);
    render(<ApiKeys api={fake} />);
    await screen.findByText("No keys yet.");
    const box = emptyStateOf("No keys yet.");
    expect(within(box).getByText("A key's secret is shown once, when you create it.").tagName).toBe(
      "P",
    );
    const create = screen.getByRole("button", { name: "Create key" });
    expect((create as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    cleanup();

    const other = createFakeAccountApi(twoAccounts(), { maxKeys: 2 });
    other.signInAs(ORG_B);
    render(<ApiKeys api={other} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    expect(screen.queryByText("No keys yet.")).toBeNull();
    expect(document.querySelector(".empty-state")).toBeNull();
  });

  it("budget: a missing budget keeps its words in a paragraph beside a hidden drawing", async () => {
    render(
      <Budget
        api={{
          getBudget: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
        }}
      />,
    );
    await screen.findByText("No budget found for this workspace in this currency.");
    emptyStateOf("No budget found for this workspace in this currency.");
  });
});
