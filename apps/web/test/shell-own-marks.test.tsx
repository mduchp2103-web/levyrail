// Get started, Policy templates and Verified rate draw their own marks in the rail (C12 nit on
// #1733: `start`, `template` and `verified`), not the marks of their groups. Two workspaces.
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

describe.each(["a", "b"])("the rail's own marks (workspace %s)", (org) => {
  it("Get started, Policy templates and Verified rate draw start, template and verified", async () => {
    const want: [string, IconName][] = [
      ["Get started", "start"],
      ["Policy templates", "template"],
      ["Verified rate", "verified"],
    ];
    const expected = new Map(want.map(([label, icon]) => [label, drawing(icon)]));
    for (const flag of ["VITE_POLICY_TEMPLATES", "VITE_VERIFIED_RATE"]) vi.stubEnv(flag, "1");
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query !== PHONE,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    render(
      <App client={client(session(org))} humanCheck={() => Promise.reject(new Error("unused"))} />,
    );
    await screen.findByRole("button", { name: "Sign out" });
    const nav = screen.getByRole("navigation");
    for (const [label] of want) {
      const link = within(nav).getByRole("link", { name: label });
      expect(link.querySelector(".lr-nav-icon svg")?.innerHTML, label).toBe(expected.get(label));
    }
  });
});
