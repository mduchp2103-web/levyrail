// The phone menu as a drawer (levyrail-ops #1 7787472954): a backdrop behind it that takes the
// tap and closes it, Sign out inside it, no hover style on a touch screen, and the Clients sheet's
// buttons in one row. Two workspaces.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, "", "/");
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
/** As `client`, but the sign-out (DELETE /v1/session) gets no answer. */
function clientSignOutFails(body: unknown) {
  return createApiClient(
    (url: RequestInfo | URL, init?: RequestInit) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session") &&
      (init?.method ?? "GET") === "GET"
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
  return { toggle, nav };
}
const scrim = () => document.querySelector(".menu-scrim");

describe.each(["a", "b"])("the phone drawer (workspace %s)", (org) => {
  it("has a backdrop only while open", async () => {
    const { toggle } = await opened(org);
    expect(scrim()).not.toBeNull();
    expect(scrim()?.getAttribute("aria-hidden")).toBe("true");
    fireEvent.click(toggle);
    expect(scrim()).toBeNull();
  });

  it("a press on the backdrop leaves it in place, so the tap ends on it and not on the page", async () => {
    const { nav } = await opened(org);
    const layer = scrim();
    if (layer === null) throw new Error("no backdrop");
    fireEvent.pointerDown(layer);
    expect(nav.hasAttribute("data-open")).toBe(true);
    expect(scrim()).toBe(layer);
  });

  it("the backdrop's click closes the drawer and gives the focus back to the button", async () => {
    const { toggle, nav } = await opened(org);
    const layer = scrim();
    if (layer === null) throw new Error("no backdrop");
    await act(async () => {
      fireEvent.click(layer);
      await Promise.resolve();
    });
    expect(nav.hasAttribute("data-open")).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });

  it("a press on Sign out, at the drawer's foot, does not close the drawer first", async () => {
    const { nav } = await opened(org);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Sign out" }));
    expect(nav.hasAttribute("data-open")).toBe(true);
  });

  it("the closed header names the session's client beside the logo (spec §6.3a)", async () => {
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const name = screen.getByRole("banner").querySelector(".current-client");
    expect(name?.textContent).toBe(`Client ${org.toUpperCase()}`);
    expect(screen.getByRole("navigation").hasAttribute("data-open")).toBe(false);
  });

  it("a press on who is signed in, at the drawer's foot, does not close the drawer", async () => {
    const { nav } = await opened(org);
    const line = screen.getByText(`Signed in as user@${org}.example · Client ${org.toUpperCase()}`);
    fireEvent.pointerDown(line);
    expect(nav.hasAttribute("data-open")).toBe(true);
  });

  it("a sign-out the server did not confirm closes the drawer, so its alert is seen", async () => {
    render(<App client={clientSignOutFails(session(org))} humanCheck={noHumanCheck} />);
    const signOut = await screen.findByRole("button", { name: "Sign out" });
    const nav = screen.getByRole("navigation");
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    await act(async () => {
      fireEvent.click(signOut);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await screen.findByText("Could not sign out. You are still signed in.");
    expect(nav.hasAttribute("data-open")).toBe(false);
  });

  it("Tab from outside the ring (a tap on a label) goes back into the drawer", async () => {
    const { toggle } = await opened(org);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(document.activeElement).toBe(toggle);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Sign out" }));
  });

  it("the Clients sheet has its own Close, for a phone where the toggle scrolled away", async () => {
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const clients = screen.getByRole("button", { name: "Clients" });
    fireEvent.click(clients);
    expect(clients.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    expect(clients.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(clients);
  });

  it("the button shows a close mark while open, and keeps its name", async () => {
    const { toggle } = await opened(org);
    expect(toggle.getAttribute("aria-label")).toBe("Menu");
    expect(toggle.textContent).toBe("✕");
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("☰");
  });
});

describe("the phone drawer's rules", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");
  const phone = [...css.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n\}/g)]
    .map((m) => m[1] ?? "")
    .join("\n");

  it("styles :hover only where a pointer can hover", () => {
    const outside = css.replace(/@media \(hover: hover\) \{[\s\S]*?\n\}/g, "");
    expect(css).toMatch(/@media \(hover: hover\) \{/);
    expect(outside).not.toMatch(/:hover/);
  });

  it("a backdrop over the page and under the drawer, and the button above both", () => {
    const z = (selector: string) =>
      Number(
        new RegExp(
          `${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{[^}]*z-index: (\\d+)`,
        ).exec(phone)?.[1],
      );
    expect(phone).toMatch(/\.menu-scrim \{[^}]*position: fixed;[^}]*inset: 0/);
    expect(z(".menu-scrim")).toBeLessThan(z("header nav[data-open]"));
    expect(z("header nav[data-open]")).toBeLessThan(z('.menu-toggle[aria-expanded="true"]'));
  });

  it("on a phone the client's name is shown, on one line, while the account line is hidden", () => {
    expect(css).toMatch(/\n\.current-client \{\s*display: none;\s*\}/);
    expect(phone).toMatch(
      /header \.current-client \{[^}]*display: block;[^}]*text-overflow: ellipsis/,
    );
    expect(phone).not.toMatch(/header \.current-client \{[^}]*display: none/);
  });

  it("the drawer's top and foot are opaque, so what scrolls under them does not show through", () => {
    expect(phone).toMatch(
      /header nav\[data-open\]::before \{[^}]*position: fixed;[^}]*top: 0;[^}]*background: var\(--card\)/,
    );
    expect(phone).toMatch(
      /header nav\[data-open\]::after \{[^}]*position: fixed;[^}]*bottom: 0;[^}]*background: var\(--card\)/,
    );
    expect(phone).toMatch(
      /header nav\[data-open\] ~ \.account > span \{[^}]*background: var\(--card\)/,
    );
  });

  it("the Clients sheet's Close shows on a phone only", () => {
    expect(css).toMatch(/\n\.sheet-close \{\s*display: none;\s*\}/);
    expect(phone).toMatch(/header \.sheet-close \{[^}]*display: inline-flex/);
  });

  it("the Clients sheet's buttons share one row, each a 44px target", () => {
    expect(phone).toMatch(/header \.client-sheet \{[^}]*position: fixed;[^}]*bottom: 0/);
    expect(phone).toMatch(
      /header \.client-sheet form > button \{[^}]*flex: 1 1 0;[^}]*min-height: 44px/,
    );
  });

  it("the drawer and the sheet do not move when no motion is asked", () => {
    const still = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(still).toMatch(/header nav\[data-open\],\s*header \.client-sheet \{\s*animation: none/);
  });
});
