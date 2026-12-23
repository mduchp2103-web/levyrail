import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { titleOf } from "../src/page-title.js";
import { navigate } from "../src/router.js";

/**
 * An action path whose id has a malformed escape is no action: App.tsx's routes show "Page not
 * found", and the tab's title says the same (C7's nit on #1356). Two workspaces.
 */
// IA v2: Approvals has its own path; `/` is the Overview.
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/approvals");
  document.title = "Levyrail";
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

function client(account: "a" | "b") {
  return createApiClient(
    (url) => {
      const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
      if (path === "/v1/session")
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

const BROKEN = ["/actions/%E0%A4%A", "/actions/%E0%A4%A/receipt", "/actions/%"];

describe("an action path that does not decode", () => {
  it.each(["a", "b"] as const)(
    "workspace %s: heading and title both say not found",
    async (account) => {
      render(
        <App client={client(account)} humanCheck={() => Promise.reject(new Error("not used"))} />,
      );
      await screen.findByRole("heading", { level: 1, name: "Approvals" });
      for (const path of BROKEN) {
        act(() => {
          navigate(path);
        });
        const h1 = await screen.findByRole("heading", { level: 1 });
        await waitFor(() => {
          expect(document.title).toBe(`${h1.textContent} · Levyrail`);
        });
        expect(document.title).toBe("Page not found · Levyrail");
      }
    },
  );

  it("titleOf: a malformed id is not found, an escaped id that decodes is still an action", () => {
    for (const path of BROKEN) expect(titleOf(path)).toBe("Page not found · Levyrail");
    expect(titleOf("/actions/a%20b")).toBe("Action · Levyrail");
    expect(titleOf("/actions/a%20b/receipt")).toBe("Receipt · Levyrail");
  });
});
