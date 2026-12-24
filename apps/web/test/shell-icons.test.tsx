// The shell after the swap (#1693): the rail's own marks (C12 #1704), the bar and the dev notice.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { PHONE } from "../src/mobile-menu.js";
import { setLeaveCheck } from "../src/router.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setLeaveCheck(null);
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

describe.each(["a", "b"])("the rail's icons (workspace %s, C12 #1704)", (org) => {
  it("each section of a group has a mark of its own, so the rail tells them apart", async () => {
    width(false);
    render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const nav = within(screen.getByRole("navigation"));
    const mark = (name: string) =>
      nav.getByRole("link", { name }).querySelector(".lr-nav-icon svg")?.innerHTML;
    const marks = ["Policies", "Budgets", "Wallets", "Approval channels", "API keys"].map(mark);
    expect(new Set(marks).size).toBe(marks.length);
  });
});

describe("the bar and the notice (C12 on #1693)", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
    "utf8",
  );
  it("from 960px the bar's row sticks under the notice, so it stays whole on scroll", () => {
    const wide = [...css.matchAll(/@media \(min-width: 960px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(wide).toMatch(
      /\.lr-app-top \{[^}]*position: sticky;[^}]*top: var\(--lr-above-app, 0px\)/,
    );
  });
  it("below 960px the dev notice stays above the open drawer", () => {
    const phone = [...css.matchAll(/@media \(max-width: 959px\) \{([\s\S]*?)\n\}/g)]
      .map((m) => m[1] ?? "")
      .join("\n");
    expect(phone).toMatch(
      /#root > \.dev-notice \{[^}]*position: relative;[^}]*z-index: calc\(var\(--lr-z-drawer\) \+ 2\)/,
    );
  });
});
