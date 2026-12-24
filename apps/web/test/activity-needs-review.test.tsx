// Second first-user walk (23/12, judgement call 1; C12 8011763923): an action whose outcome is
// UNKNOWN needs a person (hard rule 5), and Activity had no view for it. A "Needs review" view
// next to Waiting asks the list route for execution UNKNOWN, keeps its place in the address
// (`?view=review`), and says so when there is none. Two orgs, the fake API.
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

function openAt(org: string, address: string) {
  vi.stubEnv("VITE_ACTIVITY", "1");
  window.history.replaceState(null, "", address);
  const fake = createFakeApi(twoOrgs());
  fake.signInAs(org);
  const list = vi.spyOn(fake, "listActions");
  render(<Activity api={fake} />);
  return list;
}

describe.each([ORG_A, ORG_B])("org %s", (org) => {
  it("the Needs review tab, right after Waiting, asks for execution UNKNOWN", async () => {
    const list = openAt(org, ACTIVITY_PATH);
    const tabs = (await screen.findAllByRole("tab")).map((t) => t.textContent);
    expect(tabs.indexOf("Needs review")).toBe(tabs.indexOf("Waiting") + 1);
    fireEvent.click(screen.getByRole("tab", { name: "Needs review" }));
    await waitFor(() => {
      expect(list.mock.calls.at(-1)?.[0]).toEqual({ execution_status: "UNKNOWN", limit: 25 });
    });
    expect(new URLSearchParams(window.location.search).get("view")).toBe("review");
  });

  it("opens on it from the address", async () => {
    const list = openAt(org, `${ACTIVITY_PATH}?view=review`);
    await waitFor(() => {
      expect(list.mock.calls.at(-1)?.[0]).toEqual({ execution_status: "UNKNOWN", limit: 25 });
    });
    expect(screen.getByRole("tab", { name: "Needs review" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("with a type that finds none, names the view", async () => {
    openAt(org, `${ACTIVITY_PATH}?view=review&type=nothing.here`);
    await screen.findByText("No nothing.here actions that need review.");
  });
});
