import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createFakeClient, FAKE_ORGS } from "../src/dev/fake-client.js";

/**
 * A page change shows no blank frame (C12's slowness items 2, 6 and 7): the page shown stays drawn
 * until the next one is ready, and the menu marks the pressed link at once. Two workspaces.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function open(org: (typeof FAKE_ORGS)[number], path: string) {
  window.history.replaceState(null, "", path);
  render(
    <App client={createFakeClient(org)} humanCheck={() => Promise.reject(new Error("not used"))} />,
  );
}

/** Every text "Loading the page…" that was ever added to the page while `run` ran. */
async function loadingLinesDuring(run: () => Promise<void>): Promise<number> {
  let seen = 0;
  const observer = new MutationObserver((records) => {
    for (const r of records)
      for (const n of r.addedNodes)
        if (n.textContent?.includes("Loading the page…") === true) seen += 1;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  try {
    await run();
  } finally {
    observer.disconnect();
  }
  return seen;
}

describe.each(FAKE_ORGS)("a page change in %s", (org) => {
  it("keeps the page shown until the next is ready: no loading line between them", async () => {
    open(org, "/approvals");
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const nav = screen.getByRole("navigation", { name: "Sections" });
    const seen = await loadingLinesDuring(async () => {
      for (const name of ["Budgets", "Policies", "Overview", "Approvals"]) {
        fireEvent.click(
          [...nav.querySelectorAll("a")].find((a) => a.textContent.startsWith(name)) as Element,
        );
        await screen.findByRole("heading", {
          level: 1,
          name: name === "Budgets" ? /Budget/ : name,
        });
      }
    });
    expect(seen).toBe(0);
  });

  it("the pressed link is the current one at once, before the next page is drawn", async () => {
    open(org, "/approvals");
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const nav = screen.getByRole("navigation", { name: "Sections" });
    const policies = [...nav.querySelectorAll("a")].find((a) =>
      a.textContent.startsWith("Policies"),
    ) as Element;
    fireEvent.click(policies);
    expect(policies.getAttribute("aria-current")).toBe("page");
    await waitFor(() => {
      expect(screen.queryByRole("heading", { level: 1, name: "Approvals" })).toBeNull();
    });
  });
});
