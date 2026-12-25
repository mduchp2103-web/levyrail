// An Approvals filter on one state with nothing in it said only "No actions." (C12, ops #5
// 8062778384 nit 3). It now says which state is empty and offers one way out, "Show all states",
// which sets the filter back to All and lists the workspace's actions. "All" and the first-run
// view are unchanged. Two workspaces, two sites.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

function show(org: string) {
  const api = createFakeApi(twoOrgs());
  api.signInAs(org);
  render(<ActionQueue api={api} />);
}

describe.each([
  [ORG_A, SITE_A],
  [ORG_B, SITE_B],
])("Approvals: an empty state filter (org %s)", (org, site) => {
  it("names the empty state, and Show all states goes back to All with its rows", async () => {
    show(org);
    fireEvent.change(screen.getByLabelText("State"), { target: { value: "DENIED" } });
    expect(await screen.findByText("No actions.")).toBeTruthy();
    expect(screen.getByText(/No action is “Denied by policy”\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show all states" }));
    expect(screen.getByLabelText<HTMLSelectElement>("State").value).toBe("");
    await screen.findAllByText(site, { selector: "td" });
    expect(screen.queryByRole("button", { name: "Show all states" })).toBeNull();
  });

  it("Show all states leaves the focus on the State filter, not on the page (C12, WCAG 2.4.3)", async () => {
    show(org);
    fireEvent.change(screen.getByLabelText("State"), { target: { value: "DENIED" } });
    const way = await screen.findByRole("button", { name: "Show all states" });
    way.focus();
    fireEvent.click(way);
    await screen.findAllByText(site, { selector: "td" });
    expect(document.activeElement).toBe(screen.getByLabelText("State"));
  });

  it("All with nothing in it offers no Show all states", async () => {
    const api = createFakeApi(twoOrgs().map((o) => ({ ...o, actions: [] })));
    api.signInAs(org);
    render(<ActionQueue api={api} />);
    fireEvent.change(screen.getByLabelText("State"), { target: { value: "" } });
    await waitFor(() => {
      expect(screen.getByText("No actions.")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Show all states" })).toBeNull();
  });
});
