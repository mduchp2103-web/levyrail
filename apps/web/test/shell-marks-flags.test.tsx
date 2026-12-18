// The rail with every flagged section on (C9 nit on #1711): each section has a mark of its own,
// except Policy templates, which shares Policy's, as the page under it.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";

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

describe.each(["a", "b"])("the rail with every flag on (workspace %s)", (org) => {
  it("no two sections share a mark, but Policy and Policy templates", async () => {
    for (const flag of [
      "VITE_OVERVIEW",
      "VITE_POLICY_TEMPLATES",
      "VITE_VERIFIED_RATE",
      "VITE_MEMBERS",
      "VITE_WEBHOOKS",
    ])
      vi.stubEnv(flag, "1");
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
    const links = within(screen.getByRole("navigation")).getAllByRole("link");
    const names = links.map((l) => l.textContent);
    for (const name of ["Members", "Webhooks", "Verified rate", "Policy templates"])
      expect(names).toContain(name);
    const byMark = new Map<string, string[]>();
    for (const l of links) {
      const mark = l.querySelector(".lr-nav-icon svg")?.innerHTML ?? "";
      if (l.textContent === "Get started" || l.textContent === "Install") continue;
      byMark.set(mark, [...(byMark.get(mark) ?? []), l.textContent]);
    }
    const shared = [...byMark.values()].filter((n) => n.length > 1);
    expect(shared).toEqual([["Policy", "Policy templates"]]);
  });
});

describe("the drawer foot (C12 nit on #1711)", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
    "utf8",
  );
  it("the Clients toggle is not pushed to the end of the row, and fills it from 641px", () => {
    expect(css).toMatch(/\.lr-sidebar-foot \.client-picker > :first-child \{\s*margin-left: 0;/);
    expect(css).toMatch(
      /@media \(min-width: 641px\) \{\s*\.lr-sidebar-foot \.client-picker > :first-child \{\s*flex: 1 1 auto;/,
    );
  });

  it("the open drawer starts under the bar and the dev notice (C12 S1 on #1725)", () => {
    const below = [...css.matchAll(/@media \(max-width: 959px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    // Below 960px too the notice is one 40px line, so its height is known.
    expect(below).toMatch(/:root:has\(#root > \.dev-notice\) \{\s*--lr-above-app: 40px;/);
    expect(below).toMatch(
      /\.lr-app-side:has\(nav\[data-open\]\) \{\s*padding-top: calc\(var\(--lr-topbar-height\) \+ var\(--lr-above-app, 0px\)\);/,
    );
  });
});
