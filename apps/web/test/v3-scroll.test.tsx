import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { navigate } from "../src/router.js";

/**
 * A page change lands at the top of the new page; Back goes where that page was left; the focus
 * moves to the content without scrolling it under the sticky top bar (C12 8102775507).
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
const client = (org: string) =>
  createApiClient(
    (url: RequestInfo | URL) =>
      (url instanceof Request ? url.url : url.toString()).endsWith("/v1/session")
        ? Promise.resolve(json(200, session(org)))
        : Promise.reject(new TypeError("network")),
    () => "__Host-levyrail_csrf=csrf",
  );
const noHumanCheck = () => Promise.reject(new Error("not used"));

describe.each(["a", "b"])("scroll on a page change (workspace %s)", (org) => {
  it("a new page starts at the top; Back returns to where the page was left", async () => {
    const scrollTo = vi.fn();
    vi.spyOn(window, "scrollTo").mockImplementation(scrollTo as never);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    window.history.replaceState(null, "", "/approvals");
    render(<App client={client(org)} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });

    vi.spyOn(window, "scrollY", "get").mockReturnValue(640);
    act(() => {
      navigate("/policies");
    });
    await waitFor(() => {
      expect(scrollTo).toHaveBeenLastCalledWith(0, 0);
    });
    await waitFor(() => {
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    });
    // The entry left behind kept its place.
    window.history.back();
    await waitFor(() => {
      expect(window.location.pathname).toBe("/approvals");
    });
    await waitFor(() => {
      expect(scrollTo).toHaveBeenLastCalledWith(0, 640);
    });
  });
});
