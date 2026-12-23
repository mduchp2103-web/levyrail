// IA v2 on a phone (brief 7857064738 point 10): a bottom bar with Overview, Approvals, Activity
// (behind its flag) and Menu, which opens the drawer. Two workspaces.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";
import { navigate } from "../src/router.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
function client(org: string) {
  return createApiClient(
    (url: RequestInfo | URL) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
        ? Promise.resolve(json(session(org)))
        : new Promise<Response>(() => undefined),
    () => "__Host-levyrail_csrf=csrf",
  );
}
function windowOf(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE ? phone : false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}
async function show(org: string, path = "/approvals") {
  window.history.replaceState(null, "", path);
  render(<App client={client(org)} humanCheck={() => Promise.reject(new Error("unused"))} />);
  await screen.findByRole("button", { name: "Sign out" });
  return screen.queryByRole("navigation", { name: "Quick links" });
}
const current = (bar: HTMLElement) =>
  within(bar)
    .getAllByRole("link")
    .filter((a) => a.getAttribute("aria-current") === "page")
    .map((a) => a.textContent);

describe.each(["a", "b"])("the bottom bar (workspace %s)", (org) => {
  it("on a phone: Overview, Approvals and Menu; Activity joins behind its flag", async () => {
    windowOf(true);
    vi.stubEnv("VITE_ACTIVITY", "0");
    const bar = await show(org);
    if (!bar) throw new Error("no bar");
    expect(
      within(bar)
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]),
    ).toEqual([
      ["Overview", "/overview"],
      ["Approvals", "/approvals"],
    ]);
    expect(within(bar).getByRole("button", { name: "Menu" }).getAttribute("aria-controls")).toBe(
      "sections",
    );
    cleanup();
    vi.stubEnv("VITE_ACTIVITY", "1");
    const withActivity = await show(org);
    if (!withActivity) throw new Error("no bar");
    expect(
      within(withActivity)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual(["Overview", "Approvals", "Activity"]);
  });

  it("marks one item; an action's page marks Approvals, or Activity when it is on", async () => {
    windowOf(true);
    vi.stubEnv("VITE_ACTIVITY", "0");
    const bar = await show(org);
    if (!bar) throw new Error("no bar");
    expect(current(bar)).toEqual(["Approvals"]);
    act(() => {
      navigate("/actions/00000000-0000-4000-8000-000000000a01");
    });
    expect(current(bar)).toEqual(["Approvals"]);
    act(() => {
      navigate("/settings/api-keys");
    });
    expect(current(bar)).toEqual([]);
    cleanup();
    vi.stubEnv("VITE_ACTIVITY", "1");
    const on = await show(org, "/actions/00000000-0000-4000-8000-000000000a01");
    if (!on) throw new Error("no bar");
    expect(current(on)).toEqual(["Activity"]);
  });

  it("a tap moves in the app, with no reload", async () => {
    windowOf(true);
    const bar = await show(org);
    if (!bar) throw new Error("no bar");
    fireEvent.click(within(bar).getByRole("link", { name: "Overview" }));
    expect(window.location.pathname).toBe("/overview");
    expect(current(bar)).toEqual(["Overview"]);
  });

  it("Menu opens the drawer and closes it again", async () => {
    windowOf(true);
    const bar = await show(org);
    if (!bar) throw new Error("no bar");
    const menu = within(bar).getByRole("button", { name: "Menu" });
    const sections = document.getElementById("sections");
    fireEvent.pointerDown(menu);
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    expect(sections?.hasAttribute("data-open")).toBe(true);
    fireEvent.pointerDown(menu);
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(sections?.hasAttribute("data-open")).toBe(false);
  });

  it("not drawn on a wide window, nor where the window cannot be measured", async () => {
    windowOf(false);
    expect(await show(org)).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    vi.stubGlobal("matchMedia", undefined);
    expect(await show(org)).toBeNull();
  });
});

describe("its CSS", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");
  it("is hidden above 768px, fixed at the foot below, with 56px targets and room kept for the page", () => {
    expect(css).toMatch(/\.lr-bottombar \{\s*display: none;\s*\}/);
    const narrow = /@media \(max-width: 768px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(narrow).toMatch(/\.lr-bottombar \{[^}]*position: fixed;[^}]*display: block;/);
    expect(narrow).toMatch(/min-height: 56px;/);
    expect(narrow).toMatch(/\.lr-app-page \{\s*padding-bottom: calc\(56px/);
  });

  it("the current item's colour wins over the link colour (same selector weight or more)", () => {
    const narrow = /@media \(max-width: 768px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(narrow).toMatch(
      /\.lr-bottombar a\.go\[aria-current="page"\][^{]*\{[^}]*color: var\(--lr-color-accent\)/,
    );
  });
});
