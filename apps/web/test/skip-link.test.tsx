import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * WCAG 2.4.1 (bypass blocks) and 2.4.3 (focus order) on the signed-in screens: a skip link comes
 * before the header, and a move to another page puts the focus at the start of its content.
 */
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

const FOCUSABLE = 'a[href], button:not([disabled]), input, select, textarea, [tabindex="0"]';

async function signedIn(org: string) {
  render(<App client={client(session(org))} humanCheck={noHumanCheck} />);
  await screen.findByRole("button", { name: "Sign out" });
  return screen.getByRole("main");
}

describe.each(["a", "b"])("skip link and focus on route change (org %s)", (org) => {
  it("the skip link is the first focusable element and points at main", async () => {
    const main = await signedIn(org);
    const first = document.body.querySelector(FOCUSABLE);
    expect(first?.textContent).toBe("Skip to content");
    expect(first?.getAttribute("href")).toBe("#main");
    expect(main.id).toBe("main");
    expect(main.getAttribute("tabindex")).toBe("-1");
    // One target only.
    expect(document.querySelectorAll("#main")).toHaveLength(1);
    // Before the header in the document.
    const header = document.querySelector("header");
    expect(header?.compareDocumentPosition(first as Node)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
  });

  it("activating the skip link moves the focus into main", async () => {
    const main = await signedIn(org);
    const skip = screen.getByRole("link", { name: "Skip to content" });
    skip.focus();
    fireEvent.click(skip);
    expect(document.activeElement).toBe(main);
    expect(window.location.pathname).toBe("/approvals");
  });

  it("the first load does not move the focus", async () => {
    window.history.replaceState(null, "", "/settings/api-keys");
    await signedIn(org);
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(document.activeElement).toBe(document.body);
  });

  it("following a nav link moves the focus to the new page's main", async () => {
    await signedIn(org);
    const link = screen.getByRole("link", { name: "API keys" });
    link.focus();
    fireEvent.click(link);
    expect(window.location.pathname).toBe("/settings/api-keys");
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("main"));
    });
  });

  it("Back (popstate) also moves the focus to main", async () => {
    await signedIn(org);
    fireEvent.click(screen.getByRole("link", { name: "Budgets" }));
    screen.getByRole("link", { name: "Budgets" }).focus();
    act(() => {
      window.history.replaceState(null, "", "/approvals");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("main"));
    });
  });
});

describe("pages without the app header", () => {
  it("sign-in has no skip link", async () => {
    render(
      <App
        client={createApiClient(
          () => Promise.resolve(json(401, { code: "unauthorized" })),
          () => "__Host-levyrail_csrf=csrf",
        )}
        humanCheck={noHumanCheck}
      />,
    );
    await screen.findByLabelText("E-mail");
    expect(screen.queryByRole("link", { name: "Skip to content" })).toBeNull();
  });
});
