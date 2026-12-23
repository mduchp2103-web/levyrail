// The ☰ menu on a phone (Đức 7619947422 item 2): the sections behind one button at the top left,
// opened as a vertical list over the page, closed by Esc, a press outside or a chosen section,
// the keyboard kept inside while open, and a wide screen as before. Two workspaces.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

afterEach(cleanup);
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

async function signedIn(org: string) {
  render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
  await screen.findByRole("button", { name: "Sign out" });
  const banner = within(screen.getByRole("banner"));
  const toggle = banner.getByRole("button", { name: "Menu" });
  const nav = banner.getByRole("navigation");
  return { toggle, nav, links: within(nav).getAllByRole("link") };
}
const key = (k: string, shiftKey = false) => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: k, shiftKey });
};

describe.each(["a", "b"])("the ☰ menu (workspace %s)", (org) => {
  it("names the sections it opens and says whether they are open", async () => {
    const { toggle, nav } = await signedIn(org);
    expect(toggle.getAttribute("aria-controls")).toBe(nav.id);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(nav.hasAttribute("data-open")).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(nav.hasAttribute("data-open")).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens on its first section, and Esc closes it and gives the focus back", async () => {
    const { toggle, nav, links } = await signedIn(org);
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(links[0]);
    key("Escape");
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it("keeps Tab and Shift+Tab between the button, the sections and Sign out while open", async () => {
    const { toggle, links } = await signedIn(org);
    fireEvent.click(toggle);
    const last = links.at(-1);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    const clients = screen.getByRole("button", { name: "Clients" });
    last?.focus();
    key("Tab");
    expect(document.activeElement).toBe(clients);
    key("Tab");
    expect(document.activeElement).toBe(signOut);
    key("Tab");
    expect(document.activeElement).toBe(toggle);
    key("Tab", true);
    expect(document.activeElement).toBe(signOut);
    key("Tab", true);
    expect(document.activeElement).toBe(clients);
    key("Tab", true);
    expect(document.activeElement).toBe(last);
  });

  it("closes on a press outside, not on a press inside", async () => {
    const { toggle, nav } = await signedIn(org);
    fireEvent.click(toggle);
    fireEvent.pointerDown(nav);
    expect(nav.hasAttribute("data-open")).toBe(true);
    fireEvent.pointerDown(screen.getByRole("main"));
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes when a section is chosen", async () => {
    const { toggle, nav } = await signedIn(org);
    fireEvent.click(toggle);
    await act(async () => {
      fireEvent.click(within(nav).getByRole("link", { name: "API keys" }));
      await Promise.resolve();
    });
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(window.location.pathname).toBe("/settings/api-keys");
  });

  it("closed, Tab is not caught", async () => {
    const { links } = await signedIn(org);
    const last = links.at(-1);
    last?.focus();
    const e = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    last?.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });
});

describe("the ☰ menu's layout rules", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");
  const shellCss = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "shell.css"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");
  const phone = [...css.matchAll(/@media \(max-width: 959px\) \{([\s\S]*?)\n\}/g)]
    .map((m) => m[1] ?? "")
    .join("\n");

  it("a wide screen shows no button and the sections as before", () => {
    expect(shellCss).toMatch(
      /@media \(min-width: 960px\) \{\s*\.lr-topbar-menu\.lr-topbar-menu \{\s*display: none;/,
    );
  });

  it("a phone shows the button first and a 44px target", () => {
    expect(shellCss).toMatch(
      /\.lr-topbar-menu\.lr-topbar-menu \{[^}]*width: var\(--lr-tap-target\)/,
    );
  });

  it("a phone hides the sections until opened, then lays them over the page as a drawer", () => {
    expect(shellCss).toMatch(/\n\.lr-app-side \{\s*display: none;\s*\}/);
    expect(phone).toMatch(
      /\.lr-app-side:has\(nav\[data-open\]\) \{[^}]*position: fixed;[^}]*top: 0;[^}]*bottom: 0;[^}]*left: 0/,
    );
  });
});
