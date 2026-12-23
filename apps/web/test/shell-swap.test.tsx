// The App shell on C12's Sidebar and TopBar (redesign spec v1, shell): one banner, the account
// rendered once (at the drawer's foot on a phone, in the TopBar from 960px), every section with
// an icon for the rail, and in-app moves that ask the page's leave check. Two workspaces.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";
import { go, setLeaveCheck } from "../src/router.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setLeaveCheck(null);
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

/** A window that is phone-width or not, as `matchMedia(PHONE)` reports it. */
function width(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE && phone,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

describe.each(["a", "b"])("the shell (workspace %s)", (org) => {
  it.each([
    [true, ".lr-sidebar-foot"],
    [false, ".lr-topbar-actions"],
  ])("phone=%s: the account is rendered once, in %s", async (phone, place) => {
    width(phone);
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    const signOut = await screen.findByRole("button", { name: "Sign out" });
    expect(screen.getAllByRole("button", { name: "Sign out" })).toHaveLength(1);
    expect(screen.getAllByText(/^Signed in as /)).toHaveLength(1);
    expect(signOut.closest(place)).not.toBeNull();
    const banner = within(screen.getByRole("banner"));
    banner.getByText(`Signed in as user@${org}.example · Client ${org.toUpperCase()}`);
    banner.getByRole("button", { name: "Menu" });
  });

  it("every section and the pinned link carry an icon for the rail", async () => {
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const links = within(screen.getByRole("navigation")).getAllByRole("link");
    expect(links.length).toBeGreaterThan(5);
    for (const a of links) {
      expect(a.querySelector(".lr-nav-icon svg")?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("a section's click moves in the app and asks the page's leave check", async () => {
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const policy = within(screen.getByRole("navigation")).getByRole("link", { name: "Policies" });
    setLeaveCheck(() => false);
    fireEvent.click(policy);
    expect(window.location.pathname).toBe("/approvals");
    setLeaveCheck(() => true);
    fireEvent.click(policy);
    expect(window.location.pathname).toBe("/policies");
  });
});

describe("go()", () => {
  it("moves only when the leave check allows it", () => {
    setLeaveCheck(() => false);
    go("/settings/api-keys");
    expect(window.location.pathname).toBe("/approvals");
    setLeaveCheck(null);
    go("/settings/api-keys");
    expect(window.location.pathname).toBe("/settings/api-keys");
  });
});

describe.each(["a", "b"])(
  "the open drawer's keyboard ring (workspace %s, C9 S1 on #1693)",
  (org) => {
    it("Tab from the last section reaches Clients, then Sign out; Shift+Tab goes back", async () => {
      width(true);
      render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
      const signOut = await screen.findByRole("button", { name: "Sign out" });
      const banner = within(screen.getByRole("banner"));
      fireEvent.click(banner.getByRole("button", { name: "Menu" }));
      const clients = banner.getByRole("button", { name: "Clients" });
      const last = within(banner.getByRole("navigation")).getAllByRole("link").at(-1);
      const tab = (shiftKey = false) => {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey });
      };
      last?.focus();
      tab();
      expect(document.activeElement).toBe(clients);
      tab();
      expect(document.activeElement).toBe(signOut);
      tab(true);
      expect(document.activeElement).toBe(clients);
      tab(true);
      expect(document.activeElement).toBe(last);
    });
  },
);

describe("the column's height (C12 S1 on #1693)", () => {
  it("from 960px the column fills the window under what sits above the shell, so its foot is in view", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    const blocks = [...css.matchAll(/@media \(min-width: 960px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(blocks).toMatch(
      /\.lr-app-side \{[^}]*top: var\(--lr-above-app, 0px\);[^}]*height: calc\(100dvh - var\(--lr-above-app, 0px\)\)/,
    );
    expect(blocks).toMatch(/#root > \.dev-notice \{[^}]*position: sticky;[^}]*top: 0/);
    expect(blocks).toMatch(/:root:has\(#root > \.dev-notice\) \{\s*--lr-above-app: 40px;/);
  });
});
