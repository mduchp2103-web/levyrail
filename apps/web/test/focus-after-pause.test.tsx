// Focus after a critical action (first-user walk at 1440): after "Pause all agents" or "Resume" is
// confirmed, and after Escape from the Ctrl+K palette, the focus must not fall to <body>. Two
// orgs, each rendering the whole App on a stub server.
//
// jsdom has no showModal, and it does not make the page behind a modal dialog inert. The stand-in
// below does both, as a browser does: while a modal dialog is open, focus() on an element outside
// it does nothing. Without that, a focus() called while the dialog is still open would pass here
// and fail in a browser.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { ORG_A, ORG_B } from "./fixtures.js";

const realFocus = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")?.value as (
  this: HTMLElement,
  options?: FocusOptions,
) => void;
beforeAll(() => {
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions) {
    const modal = [...document.querySelectorAll<HTMLDialogElement>("dialog[data-modal]")].find(
      (d) => d.open,
    );
    if (modal !== undefined && !modal.contains(this)) return; // inert behind a modal dialog
    realFocus.call(this, options);
  };
});
afterAll(() => {
  HTMLElement.prototype.focus = realFocus;
});
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
    this.setAttribute("data-modal", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.removeAttribute("data-modal");
  };
  window.history.replaceState(null, "", "/approvals");
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/approvals");
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** One org's server: its session, its kill switch (kept across calls), no API keys. */
function server(org: string, paused: boolean) {
  let state: "on" | "off" = paused ? "on" : "off";
  let since: string | null = paused ? "2026-12-20T10:00:00Z" : null;
  const fetchImpl = (url: RequestInfo | URL, init?: RequestInit) => {
    const path = (url instanceof Request ? url.url : url.toString()).split("?")[0] ?? "";
    const method = (url instanceof Request ? url.method : init?.method) ?? "GET";
    if (path.endsWith("/v1/session"))
      return Promise.resolve(
        json({
          user: { id: `u-${org}`, display_name: `User ${org}`, email: `user@${org}.example` },
          org: { id: org, name: `Client ${org.slice(-2)}` },
          expires_at: "2030-12-01T08:00:00Z",
          locked: false,
        }),
      );
    if (path.endsWith("/v1/kill-switch") && method === "POST") {
      const raw = url instanceof Request ? null : init?.body;
      const body = JSON.parse(typeof raw === "string" ? raw : "{}") as {
        state: "on" | "off";
        reason: string;
      };
      state = body.state;
      since = state === "on" ? "2026-12-23T09:00:00Z" : null;
      return Promise.resolve(
        json({
          scope: "org",
          api_key_id: null,
          state,
          reason: body.reason,
          occurred_at: "2026-12-23T09:00:00Z",
        }),
      );
    }
    if (path.endsWith("/v1/kill-switch"))
      return Promise.resolve(
        json({ org: { state, since }, api_keys: [], global: { state: "off" } }),
      );
    if (path.endsWith("/v1/api-keys"))
      return Promise.resolve(json({ data: [], next_cursor: null }));
    return new Promise<Response>(() => undefined); // every other read stays out
  };
  return createApiClient(fetchImpl, () => "__Host-levyrail_csrf=csrf");
}

async function show(org: string, paused = false) {
  render(
    <App client={server(org, paused)} humanCheck={() => Promise.reject(new Error("unused"))} />,
  );
  await screen.findByRole("button", { name: "Sign out" });
  await screen.findByRole("button", { name: paused ? "Resume agents" : "Pause all agents" });
  // Let React run the effects of that render, the key listener among them.
  await act(async () => {
    await Promise.resolve();
  });
}

async function confirm(dialogName: string, submit: string) {
  const dialog = await screen.findByRole("dialog", { name: dialogName });
  const reason = within(dialog).getByLabelText("Reason (required)");
  reason.focus(); // a keyboard user is in the form when it is sent
  fireEvent.change(reason, { target: { value: "incident 42" } });
  fireEvent.click(within(dialog).getByRole("button", { name: submit }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: dialogName })).toBeNull();
  });
}

const notOnBody = () => {
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).not.toBeNull();
};

describe.each([
  ["A", ORG_A],
  ["B", ORG_B],
] as const)("org %s", (_, org) => {
  it("after Pause all agents is confirmed, the focus is on the top bar's button", async () => {
    await show(org);
    const bar = screen.getByRole("button", { name: "Pause all agents" });
    bar.focus();
    fireEvent.click(bar);
    await confirm("Pause all agents?", "Pause all agents");
    await screen.findByText(/^All agents are paused/);
    const resume = await screen.findByRole("button", { name: "Resume agents" });
    notOnBody();
    expect(document.activeElement).toBe(resume);
  });

  it("after the banner's Resume is confirmed, the focus is on the top bar's button", async () => {
    await show(org, true);
    const resume = screen.getByRole("button", { name: "Resume" });
    resume.focus();
    fireEvent.click(resume);
    await confirm("Resume all agents?", "Resume");
    await waitFor(() => {
      expect(screen.queryByText(/^All agents are paused/)).toBeNull();
    });
    const bar = await screen.findByRole("button", { name: "Pause all agents" });
    notOnBody();
    expect(document.activeElement).toBe(bar);
  });

  it("Cancel in the confirmation puts the focus back on the top bar's button", async () => {
    await show(org);
    const bar = screen.getByRole("button", { name: "Pause all agents" });
    bar.focus();
    fireEvent.click(bar);
    const dialog = await screen.findByRole("dialog", { name: "Pause all agents?" });
    within(dialog).getByLabelText("Reason (required)").focus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Pause all agents?" })).toBeNull();
    expect(document.activeElement).toBe(bar);
  });

  it("the palette opened with Ctrl+K from nothing focused: Escape puts the focus on main", async () => {
    await show(org);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    });
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    expect(document.activeElement).toBe(within(dialog).getByRole("combobox"));
    act(() => {
      fireEvent(dialog, new Event("cancel")); // Escape
    });
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
    notOnBody();
    expect(document.activeElement).toBe(document.querySelector("main"));
  });

  it("the palette opened from its button: Escape puts the focus back on the button", async () => {
    await show(org);
    const button = screen.getByRole("button", { name: "Search pages" });
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: "Search pages" });
    expect(document.activeElement).toBe(within(dialog).getByRole("combobox"));
    act(() => {
      fireEvent(dialog, new Event("cancel")); // Escape
    });
    expect(screen.queryByRole("dialog", { name: "Search pages" })).toBeNull();
    expect(document.activeElement).toBe(button);
  });
});
