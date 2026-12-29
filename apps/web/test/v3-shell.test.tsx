import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";

/**
 * The web-v3 shell in direction A (C12's shell.html; ops #5 8101278864): the workspace at the head
 * of the menu, who is signed in at its foot at every width, the trail (workspace / page) in the
 * bar, search as a field, and the agents' state as a word beside the act. Two workspaces.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/approvals");
});

const session = (org: string) => ({
  user: {
    id: `u-${org}`,
    display_name: `User ${org}`,
    email: `a-rather-long-address@${org}.example`,
  },
  org: { id: `org-${org}`, name: `Client ${org.toUpperCase()}` },
  expires_at: "2026-12-01T08:00:00Z",
  locked: false,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function client(org: string) {
  return createApiClient(
    (url: RequestInfo | URL) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
        ? Promise.resolve(json(200, session(org)))
        : Promise.reject(new TypeError("network")),
    () => "__Host-levyrail_csrf=csrf",
  );
}
function width(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE && phone,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}
const css = readFileSync(join(import.meta.dirname, "..", "src", "v3-shell.css"), "utf8");
const main = readFileSync(join(import.meta.dirname, "..", "src", "main.tsx"), "utf8");

describe.each(["a", "b"])("the v3 shell (workspace %s)", (org) => {
  it.each([true, false])("phone=%s: who is signed in is at the foot of the menu", async (phone) => {
    width(phone);
    render(<App client={client(org)} humanCheck={() => Promise.reject(new Error("unused"))} />);
    const signOut = await screen.findByRole("button", { name: "Sign out" });
    expect(signOut.closest(".lr-sidebar-foot")).not.toBeNull();
    const who = screen.getByText(/^Signed in as /);
    expect(who.closest(".lr-sidebar-foot")).not.toBeNull();
    // A long address keeps its whole text in the title; the column cuts it with "…".
    expect(who.getAttribute("title")).toBe(
      `a-rather-long-address@${org}.example · Client ${org.toUpperCase()}`,
    );
  });

  it("the menu's head names the workspace this session acts for", async () => {
    width(false);
    render(<App client={client(org)} humanCheck={() => Promise.reject(new Error("unused"))} />);
    await screen.findByRole("button", { name: "Sign out" });
    const card = document.querySelector(".lr-sidebar-workspace .lr-workspace") as HTMLElement;
    expect(within(card).getByText(`Client ${org.toUpperCase()}`)).toBeTruthy();
    expect(card.querySelector(".lr-workspace-mark")?.textContent).toBe(`C${org.toUpperCase()}`);
  });

  it("the bar's trail is workspace / page; the page's name is not a second text of its h1", async () => {
    width(false);
    render(<App client={client(org)} humanCheck={() => Promise.reject(new Error("unused"))} />);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    const trail = document.querySelector(".lr-topbar .lr-crumb") as HTMLElement;
    expect(trail.querySelector(".lr-crumb-org")?.textContent).toBe(`Client ${org.toUpperCase()}`);
    expect(trail.querySelector(".lr-crumb-page")?.getAttribute("data-page")).toBe("Approvals");
    expect(screen.getAllByText("Approvals", { selector: "h1" })).toHaveLength(1);
  });

  it("search is a field that keeps its name", async () => {
    width(false);
    render(<App client={client(org)} humanCheck={() => Promise.reject(new Error("unused"))} />);
    const search = await screen.findByRole("button", { name: "Search pages" });
    expect(search.querySelector(".lr-topbar-search-label")?.textContent).toBe("Search pages");
  });
});

describe("the v3 shell's stylesheet", () => {
  it("is loaded after styles.css, so it wins at equal specificity", () => {
    expect(main.indexOf('import "./v3-shell.css"')).toBeGreaterThan(
      main.indexOf('import "./styles.css"'),
    );
  });

  it("paints the column the whole height of the page", () => {
    expect(css).toMatch(/\.lr-app\.lr-app--banner \{\s*background: linear-gradient\(/);
  });

  it("the page's name in the trail is drawn from its attribute", () => {
    expect(css).toMatch(/\.lr-crumb-page::after \{\s*content: attr\(data-page\);/);
  });
});
