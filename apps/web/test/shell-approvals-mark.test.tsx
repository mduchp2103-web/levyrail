// With Activity on, Approvals and Activity no longer share a mark (C12 nit on #1778): Approvals draws
// `approvals` (#1783), Activity keeps `activity`. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";
import { Icon, type IconName } from "../src/ui/Icon.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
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

function drawing(name: IconName): string {
  const { container } = render(<Icon name={name} />);
  const html = container.querySelector("svg")?.innerHTML ?? "";
  cleanup();
  return html;
}

describe.each(["a", "b"])("Approvals and Activity marks (workspace %s)", (org) => {
  it("Approvals draws approvals, Activity draws activity, and the two differ", async () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query !== PHONE,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const approvals = drawing("approvals");
    const activity = drawing("activity");
    expect(approvals).not.toBe(activity);
    render(
      <App client={client(session(org))} humanCheck={() => Promise.reject(new Error("unused"))} />,
    );
    await screen.findByRole("button", { name: "Sign out" });
    const nav = screen.getByRole("navigation");
    const mark = (label: string) =>
      within(nav).getByRole("link", { name: label }).querySelector(".lr-nav-icon svg")?.innerHTML;
    expect(mark("Approvals")).toBe(approvals);
    expect(mark("Activity")).toBe(activity);
  });
});
