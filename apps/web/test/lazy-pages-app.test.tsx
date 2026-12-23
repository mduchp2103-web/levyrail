import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { navigate } from "../src/router.js";

// Mobile load (#1820): the split pages in the app itself. The Budget page's code cannot be
// fetched; the Install page's code is counted when it is fetched.
const fetched = vi.hoisted(() => ({ install: 0 }));
vi.mock("../src/Budget.js", () => {
  throw new Error("chunk gone");
});
vi.mock("../src/Install.js", async (original) => {
  fetched.install += 1;
  return original();
});

// IA v2: Approvals has its own path; `/` is the Overview.
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/approvals");
});

const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: "Bo", email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-0000000000b1", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;

/** The session answers; every other request stays unanswered, so each screen stays as it opens. */
function client(account: "a" | "b") {
  return createApiClient(
    (url, init) => {
      const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
      if (`${init?.method ?? "GET"} ${path}` === "GET /v1/session")
        return Promise.resolve(
          new Response(JSON.stringify(SESSIONS[account]), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
}
const noHumanCheck = () => Promise.reject(new Error("not used"));

describe("split pages in the app", () => {
  it.each(["a", "b"] as const)(
    "workspace %s: a page that did not load leaves nothing behind for the next page (C9 S2)",
    async (account) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.stubGlobal("requestIdleCallback", () => 0); // the idle fetch never runs here
      vi.stubGlobal("cancelIdleCallback", () => undefined);
      render(<App client={client(account)} humanCheck={noHumanCheck} />);
      await screen.findByRole("heading", { level: 1, name: "Approvals" });
      act(() => {
        navigate("/budgets");
      });
      await screen.findByRole("heading", { level: 1, name: "This page did not load" });
      expect(screen.getByRole("alert").textContent).toContain("Check the connection");
      act(() => {
        navigate("/settings/api-keys");
      });
      await screen.findByRole("heading", { level: 1, name: "API keys" });
      expect(screen.queryByText("This page did not load")).toBeNull();
    },
  );

  it("once signed in, the split pages are fetched while the browser is idle", async () => {
    let idle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      idle = cb;
      return 1;
    });
    vi.stubGlobal("cancelIdleCallback", () => undefined);
    const before = fetched.install;
    render(<App client={client("a")} humanCheck={noHumanCheck} />);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    await vi.waitFor(() => {
      expect(idle).toBeDefined();
    });
    expect(fetched.install).toBe(before);
    await act(async () => {
      idle?.();
      await vi.waitFor(
        () => {
          expect(fetched.install).toBe(before + 1);
        },
        { timeout: 5000 },
      );
    });
  });
});
