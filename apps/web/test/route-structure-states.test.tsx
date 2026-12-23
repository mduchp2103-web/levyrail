import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * Every signed-in route keeps exactly one main landmark and one level-1 heading (#1033) while its
 * own requests are pending, when they fail, and when they are refused; and the skip link still
 * works after a client-side move (#1044, #1048). Two workspaces each.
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
const noHumanCheck = () => Promise.reject(new Error("not used"));

type Other = "pending" | "network" | "500" | "403" | "404";
/** Answers the session; every other request is left pending, fails, or is refused. */
function client(org: string, other: Other) {
  return createApiClient(
    (url: RequestInfo | URL) => {
      if ((url instanceof Request ? url.url : url.toString()).endsWith("/v1/session"))
        return Promise.resolve(json(200, session(org)));
      if (other === "pending") return new Promise<Response>(() => {});
      if (other === "network") return Promise.reject(new TypeError("network"));
      if (other === "500") return Promise.resolve(json(500, { code: "internal" }));
      if (other === "404") return Promise.resolve(json(404, { code: "not_found" }));
      return Promise.resolve(json(403, { code: "forbidden" }));
    },
    () => "__Host-levyrail_csrf=csrf",
  );
}

const ACTION = "00000000-0000-4000-8000-000000000a01";
const PATHS = [
  "/approvals",
  "/settings/api-keys",
  "/settings/general",
  "/budgets",
  "/policies",
  "/policies/preview",
  "/reports",
  "/wallets",
  "/settings/approval-channels",
  "/settings/approval-channels/email",
  "/start",
  "/install",
  `/actions/${ACTION}`,
  `/actions/${ACTION}/receipt`,
  "/report/client",
];

function expectOneMainOneH1() {
  expect(screen.getAllByRole("main")).toHaveLength(1);
  const h1s = screen.getAllByRole("heading", { level: 1 });
  expect(h1s).toHaveLength(1);
  expect(h1s[0]?.textContent.trim()).not.toBe("");
  expect(screen.getByRole("main").contains(h1s[0] as Node)).toBe(true);
}

describe.each(["a", "b"])("one main and one h1 on every route (org %s)", (org) => {
  it.each(
    PATHS.flatMap((p) => (["pending", "network", "500", "403", "404"] as const).map((o) => [p, o])),
  )("%s with its requests %s", async (path, other) => {
    window.history.replaceState(null, "", path);
    render(<App client={client(org, other as Other)} humanCheck={noHumanCheck} />);
    await screen.findAllByRole("main");
    // Past the sign-in frame (its h1 reads "Levyrail") and past a lazy page's code load
    // ("Loading the page…", no h1 yet): wait for the page's own h1.
    await waitFor(
      () => {
        expect(screen.queryByText("Loading the page…")).toBeNull();
        const h1s = screen.queryAllByRole("heading", { level: 1 });
        expect(h1s.length).toBeGreaterThan(0);
        expect(h1s.some((h) => h.textContent.trim() === "Levyrail")).toBe(false);
      },
      { timeout: 5000 },
    );
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expectOneMainOneH1();
  });
});

describe.each(["a", "b"])("the client report before it can be shown (org %s)", (org) => {
  // Drawn without the app's header: its h1 is its own, and is the agency's name only once loaded.
  it.each(["pending", "network", "500", "403", "404"] as const)(
    "with its requests %s, the one h1 reads Client report",
    async (other) => {
      window.history.replaceState(null, "", "/report/client");
      render(<App client={client(org, other)} humanCheck={noHumanCheck} />);
      await screen.findAllByRole("main");
      await act(() => new Promise((r) => setTimeout(r, 20)));
      expectOneMainOneH1();
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Client report");
    },
  );

  it("with no branding saved, the one h1 reads Client report", async () => {
    window.history.replaceState(null, "", "/report/client");
    const noBranding = createApiClient(
      (url: RequestInfo | URL) => {
        const path = url instanceof Request ? url.url : url.toString();
        if (path.endsWith("/v1/session")) return Promise.resolve(json(200, session(org)));
        if (path.endsWith("/v1/report/branding"))
          return Promise.resolve(json(200, { branding: null }));
        return new Promise<Response>(() => {});
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    render(<App client={noBranding} humanCheck={noHumanCheck} />);
    await screen.findByText(/No branding is saved yet/);
    expectOneMainOneH1();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Client report");
  });
});

describe.each(["a", "b"])("skip link after client-side moves (org %s)", (org) => {
  it("after a nav link, the skip link still targets the one main and keeps the path", async () => {
    render(<App client={client(org, "network")} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    for (const name of ["API keys", "Budgets", "Wallets"]) {
      fireEvent.click(screen.getByRole("link", { name }));
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("main"));
      });
      const path = window.location.pathname;
      const skip = screen.getByRole("link", { name: "Skip to content" });
      skip.focus();
      expect(fireEvent.click(skip)).toBe(false);
      expect(document.activeElement).toBe(screen.getByRole("main"));
      expect(window.location.pathname).toBe(path);
      expect(window.location.hash).toBe("");
      expect(document.querySelectorAll("#main")).toHaveLength(1);
    }
  });

  it("a move to the path already shown does not take the focus from where it is", async () => {
    window.history.replaceState(null, "", "/settings/api-keys");
    render(<App client={client(org, "network")} humanCheck={noHumanCheck} />);
    await screen.findByRole("button", { name: "Sign out" });
    const link = within(screen.getByRole("navigation", { name: "Sections" })).getByRole("link", {
      name: "API keys",
    });
    link.focus();
    fireEvent.click(link);
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(window.location.pathname).toBe("/settings/api-keys");
    expect(document.activeElement).toBe(link);
  });
});
