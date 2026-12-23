// Activity keeps its place in the address: the view and the type filter live in the query string
// (`/activity?view=waiting&type=http.request`), read on load and written with replaceState, so
// opening a receipt and pressing Back, or a reload, comes back to the same view. A filter change is
// no new history step. Nothing but the view and the type name goes in the address. Two workspaces.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_PATH, Activity } from "../src/Activity.js";
import { createFakeApi } from "../src/fake-api.js";
import { ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

const ORGS = [
  ["org A", ORG_A],
  ["org B", ORG_B],
] as const;

function openAt(org: string, address: string) {
  vi.stubEnv("VITE_ACTIVITY", "1");
  window.history.replaceState(null, "", address);
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const list = vi.spyOn(fake, "listActions");
  render(<Activity api={fake} />);
  return list;
}

const filterBy = (type: string) => {
  fireEvent.change(screen.getByLabelText("Action type"), { target: { value: type } });
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
};
const selected = () => screen.getByRole("tab", { selected: true }).textContent;

describe.each(ORGS)("Activity in the address, %s", (_name, org) => {
  it("a chosen view and type are written to the query string", async () => {
    openAt(org, ACTIVITY_PATH);
    await screen.findAllByRole("link", { name: "cms.publish_post" });
    fireEvent.click(screen.getByRole("tab", { name: "Waiting" }));
    filterBy(" cms.publish_post ");
    await waitFor(() => {
      expect(window.location.pathname).toBe(ACTIVITY_PATH);
      const params = new URLSearchParams(window.location.search);
      expect(params.get("view")).toBe("waiting");
      expect(params.get("type")).toBe("cms.publish_post");
      expect([...params.keys()].sort()).toEqual(["type", "view"]);
    });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    await waitFor(() => {
      expect(window.location.search).toBe("");
    });
  });

  it("an address with a view and a type opens that view and type", async () => {
    const list = openAt(org, `${ACTIVITY_PATH}?view=failed&type=http.request`);
    await screen.findByRole("table", { name: "Failed actions" });
    expect(selected()).toBe("Failed");
    expect(list).toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>("Action type").value).toBe("http.request");
    for (const [q] of list.mock.calls)
      expect(q).toMatchObject({ execution_status: "FAILED", type: "http.request" });
  });

  it("an unknown view and an empty type fall back to All with no filter", async () => {
    openAt(org, `${ACTIVITY_PATH}?view=bogus&type=%20`);
    await screen.findAllByRole("link", { name: "cms.publish_post" });
    expect(selected()).toBe("All");
    expect(screen.getByLabelText<HTMLInputElement>("Action type").value).toBe("");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("changing a view or a filter adds no history entry", async () => {
    const push = vi.spyOn(window.history, "pushState");
    openAt(org, ACTIVITY_PATH);
    const before = window.history.length;
    await screen.findAllByRole("link", { name: "cms.publish_post" });
    fireEvent.click(screen.getByRole("tab", { name: "Verified" }));
    filterBy("http.request");
    await waitFor(() => {
      expect(window.location.search).toBe("?view=verified&type=http.request");
    });
    expect(push).not.toHaveBeenCalled();
    expect(window.history.length).toBe(before);
  });
  it("the empty message names the view", async () => {
    openAt(org, `${ACTIVITY_PATH}?view=verified&type=cms.publish_post`);
    await screen.findByText("No verified cms.publish_post actions.");
    fireEvent.click(screen.getByRole("tab", { name: "Failed" }));
    await screen.findByText("No failed cms.publish_post actions.");
    expect(screen.queryByText(/actions here\./)).toBeNull();
  });

  it("with a type that finds nothing, the Waiting tab names the view", async () => {
    openAt(org, `${ACTIVITY_PATH}?view=waiting&type=http.request`);
    await screen.findByText("No waiting http.request actions.");
  });
});
