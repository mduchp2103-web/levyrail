// IA v2 Ctrl+K (brief 7857064738 point 9): go to any page of the sidebar by typing part of its
// name. Two workspaces; jsdom has no <dialog> showModal, so it is stubbed as other dialog tests do.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
});

const session = (org: string) => ({
  user: { id: `u-${org}`, display_name: `User ${org}`, email: `user@${org}.example` },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2030-12-01T08:00:00Z",
  locked: false,
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
function client(sessions: () => unknown) {
  return createApiClient(
    (url: RequestInfo | URL) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
        ? Promise.resolve(json(sessions()))
        : new Promise<Response>(() => undefined),
    () => "__Host-levyrail_csrf=csrf",
  );
}
async function show(org: string) {
  window.history.replaceState(null, "", "/approvals");
  render(
    <App
      client={client(() => session(org))}
      humanCheck={() => Promise.reject(new Error("unused"))}
    />,
  );
  await screen.findByRole("button", { name: "Sign out" });
  // Let React run the effects of that render, the key listener among them.
  await act(async () => {
    await Promise.resolve();
  });
}
const ctrlK = (meta = false) => {
  act(() => {
    fireEvent.keyDown(document, { key: "k", ctrlKey: !meta, metaKey: meta });
  });
};
const options = () =>
  within(screen.getByRole("listbox", { name: "Pages" }))
    .getAllByRole("option")
    .map((o) => o.textContent);

describe.each(["a", "b"])("Ctrl+K (workspace %s)", (org) => {
  it("opens from the keys and from the top bar's button, which has a name and a tooltip", async () => {
    await show(org);
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
    ctrlK();
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    expect(document.activeElement).toBe(within(dialog).getByRole("combobox"));
    ctrlK(); // the same keys shut it
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
    ctrlK(true); // ⌘K on a Mac
    expect(screen.getByRole("dialog", { name: "Search pages" })).toBeTruthy();
    fireEvent(screen.getByRole("dialog", { name: "Search pages" }), new Event("cancel")); // Escape
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
    const button = screen.getByRole("button", { name: "Search pages" });
    expect(button.getAttribute("title")).toBe("Search pages (Ctrl+K)");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Control+K Meta+K");
    fireEvent.click(button);
    expect(screen.getByRole("dialog", { name: "Search pages" })).toBeTruthy();
  });

  it("lists the sidebar's pages, filters by name or group, and says when none match", async () => {
    await show(org);
    ctrlK();
    const all = options();
    expect(all).toContain("Overview");
    expect(all).toContain("API keysOrganization");
    // The sidebar's pinned link is a page too.
    expect(all).toContain("Usage and kill switch");
    const box = within(screen.getByRole("dialog", { name: "Search pages" })).getByRole("combobox");
    fireEvent.change(box, { target: { value: "KEY" } });
    expect(options()).toEqual(["API keysOrganization"]);
    fireEvent.change(box, { target: { value: "spend" } });
    expect(options()).toEqual(["BudgetsSpend", "WalletsSpend", "ReportsSpend"]);
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(within(screen.getByRole("listbox", { name: "Pages" })).queryAllByRole("option")).toEqual(
      [],
    );
    expect(screen.getByText("No page matches “zzz”.")).toBeTruthy();
    expect(box.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("arrows move the active option, Enter goes there and closes", async () => {
    await show(org);
    ctrlK();
    const box = within(screen.getByRole("dialog", { name: "Search pages" })).getByRole("combobox");
    fireEvent.change(box, { target: { value: "spend" } });
    const active = () =>
      document.getElementById(box.getAttribute("aria-activedescendant") ?? "")?.textContent;
    expect(active()).toBe("BudgetsSpend");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(active()).toBe("WalletsSpend");
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "ArrowUp" }); // wraps to the last
    expect(active()).toBe("ReportsSpend");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(window.location.pathname).toBe("/reports");
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
  });

  it("a click on an option goes there", async () => {
    await show(org);
    ctrlK();
    fireEvent.change(
      within(screen.getByRole("dialog", { name: "Search pages" })).getByRole("combobox"),
      { target: { value: "overview" } },
    );
    fireEvent.click(screen.getByRole("option", { name: /Overview/ }));
    expect(window.location.pathname).toBe("/overview");
  });
});

describe("signed out", () => {
  it("the keys do nothing and there is no button", async () => {
    window.history.replaceState(null, "", "/approvals");
    render(
      <App
        client={createApiClient(
          () =>
            Promise.resolve(
              new Response(
                JSON.stringify({ type: "about:blank", status: 401, code: "unauthenticated" }),
                {
                  status: 401,
                  headers: { "Content-Type": "application/problem+json" },
                },
              ),
            ),
          () => "",
        )}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    await screen.findByRole("heading", { level: 1 });
    ctrlK();
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Search pages" })).toBeNull();
  });
});
