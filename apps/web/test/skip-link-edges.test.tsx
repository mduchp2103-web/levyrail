import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * Follow-up cases for the skip link: a modified click is left to the browser, and a fresh mount
 * never moves the focus, even after an earlier one had moved it on a route change.
 */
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

/** Answers the session only; every screen's own request fails, which is enough here. */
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
  return screen.getByRole("main");
}

describe.each(["a", "b"])("skip link edge cases (org %s)", (org) => {
  it("a modified or middle click is left to the browser: no focus move, default not prevented", async () => {
    await signedIn(org);
    const skip = screen.getByRole("link", { name: "Skip to content" });
    skip.focus();
    expect(fireEvent.click(skip, { ctrlKey: true })).toBe(true);
    expect(fireEvent.click(skip, { metaKey: true })).toBe(true);
    expect(fireEvent.click(skip, { shiftKey: true })).toBe(true);
    expect(fireEvent.click(skip, { altKey: true })).toBe(true);
    expect(fireEvent.click(skip, { button: 1 })).toBe(true);
    expect(document.activeElement).toBe(skip);
    expect(fireEvent.click(skip)).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("a fresh mount on another path does not move the focus, after an earlier route change did", async () => {
    await signedIn(org);
    const link = screen.getByRole("link", { name: "API keys" });
    link.focus();
    fireEvent.click(link);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("main"));
    });
    cleanup();
    (document.activeElement as HTMLElement | null)?.blur();
    window.history.replaceState(null, "", "/budget");
    await signedIn(org);
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(document.activeElement).toBe(document.body);
  });
});
