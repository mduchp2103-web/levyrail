// C7's two nits on #1296: the ☰ menu also closes on a change of page that is not a click in it
// (Back, a redirect from navigate()), and when the window grows past the phone width. Two
// workspaces.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";
import { navigate } from "../src/router.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});

const session = (org: string) => ({
  user: { id: `u-${org}`, display_name: `User ${org}`, email: `user@${org}.example` },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function client(body: unknown) {
  return createApiClient(
    (url: RequestInfo | URL) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
        ? Promise.resolve(json(200, body))
        : Promise.reject(new TypeError("network")),
    () => "__Host-levyrail_csrf=csrf",
  );
}
const noHumanCheck = () => Promise.reject(new Error("not used"));

async function opened(org: string) {
  render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
  await screen.findByRole("button", { name: "Sign out" });
  const banner = within(screen.getByRole("banner"));
  const toggle = banner.getByRole("button", { name: "Menu" });
  const nav = banner.getByRole("navigation");
  fireEvent.click(toggle);
  expect(nav.hasAttribute("data-open")).toBe(true);
  return { toggle, nav };
}

/** A phone-width window that can be widened: `matchMedia(PHONE)` and its change listeners. */
function phoneWindow() {
  const listeners = new Set<(e: { matches: boolean }) => void>();
  const list = {
    media: PHONE,
    matches: true,
    addEventListener: (_: string, f: (e: { matches: boolean }) => void) => listeners.add(f),
    removeEventListener: (_: string, f: (e: { matches: boolean }) => void) => listeners.delete(f),
  };
  vi.stubGlobal("matchMedia", (query: string) => {
    expect(query).toBe(PHONE);
    return list;
  });
  return {
    widen: () => {
      list.matches = false;
      for (const f of [...listeners]) f({ matches: false });
    },
  };
}

describe.each(["a", "b"])("the ☰ menu closes by itself (workspace %s)", (org) => {
  it("on a change of page that is not a click in it (a redirect, Back)", async () => {
    const { toggle, nav } = await opened(org);
    act(() => {
      navigate("/settings/api-keys");
    });
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(nav.hasAttribute("data-open")).toBe(true);
    act(() => {
      window.history.back();
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await vi.waitFor(() => {
      expect(nav.hasAttribute("data-open")).toBe(false);
    });
  });

  it("does not open again by itself on coming back to the page it was opened on", async () => {
    const { toggle, nav } = await opened(org);
    act(() => {
      navigate("/settings/api-keys");
    });
    expect(nav.hasAttribute("data-open")).toBe(false);
    act(() => {
      window.history.back();
    });
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/approvals");
    });
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("when the window grows past the phone width", async () => {
    const window = phoneWindow();
    const { toggle, nav } = await opened(org);
    act(() => {
      window.widen();
    });
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});
