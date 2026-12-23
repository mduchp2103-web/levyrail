// "Get started" leaves the sidebar once the Overview has its Recommendations card (C12 7998761033 on
// levyrail-ops #4): /start stays the first-run page, reached from that card, the empty Approvals
// queue and Ctrl+K. Two workspaces; jsdom has no <dialog> showModal, so it is stubbed.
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

describe.each(["a", "b"])("Get started off the rail (workspace %s)", (org) => {
  it("is not in the sidebar", async () => {
    await show(org);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(within(nav).queryByRole("link", { name: "Get started" })).toBeNull();
  });

  it("is still a page of Ctrl+K, and opens /start", async () => {
    await show(org);
    ctrlK();
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    const field = within(dialog).getByRole("combobox");
    fireEvent.change(field, { target: { value: "get st" } });
    const option = within(screen.getByRole("listbox", { name: "Pages" })).getByRole("option", {
      name: /Get started/,
    });
    fireEvent.click(option);
    expect(window.location.pathname).toBe("/start");
  });
});
