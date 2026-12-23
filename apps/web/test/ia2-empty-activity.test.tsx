// IA v2 point 8 on Activity: a workspace with no actions at all sees the same use cases as the
// empty Approvals queue (FirstRunCases) under its empty list. A tab or a type filter that finds
// nothing, a failed read and a workspace with actions show none.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Activity } from "../src/Activity.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ACTION_A1, ACTION_B1, HASH_A, HASH_B, SITE_A, SITE_B, action } from "./fixtures.js";

afterEach(cleanup);

const CASES = "What Levyrail does for your agents";
const list = (data: ActionStatus[]) => ({
  listActions: () => Promise.resolve({ data, next_cursor: null }),
});

describe("the empty Activity list", () => {
  it("a workspace with no actions: the use cases under the list, one primary button", async () => {
    render(<Activity api={list([])} />);
    await screen.findByText("No actions yet.");
    const region = screen.getByRole("region", { name: CASES });
    expect(region.querySelectorAll(".lr-btn--primary")).toHaveLength(1);
    expect(document.querySelectorAll(".lr-btn--primary")).toHaveLength(1);
  });

  it("another tab that finds nothing is not a new workspace", async () => {
    render(<Activity api={list([])} />);
    await screen.findByText("No actions yet.");
    fireEvent.click(screen.getByRole("tab", { name: "Waiting" }));
    await screen.findByText("Nothing is waiting for a decision.");
    expect(screen.queryByRole("region", { name: CASES })).toBeNull();
  });

  it("a type filter that finds nothing is not a new workspace", async () => {
    render(<Activity api={list([])} />);
    await screen.findByText("No actions yet.");
    fireEvent.change(screen.getByLabelText("Action type"), { target: { value: "cms.x" } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await screen.findByText("No cms.x actions here.");
    expect(screen.queryByRole("region", { name: CASES })).toBeNull();
  });

  it("a failed read says so and shows no use cases", async () => {
    render(<Activity api={{ listActions: () => Promise.reject(new Error("down")) }} />);
    await screen.findByText("Could not load the actions.");
    expect(screen.queryByRole("region", { name: CASES })).toBeNull();
  });

  it.each([
    ["org A", ACTION_A1, SITE_A, HASH_A],
    ["org B", ACTION_B1, SITE_B, HASH_B],
  ])("%s with actions: its list, no use cases", async (_org, id, site, hash) => {
    render(<Activity api={list([action(id, site, hash).status])} />);
    await screen.findByRole("link", { name: "cms.publish_post" });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: CASES })).toBeNull();
    });
  });
});
