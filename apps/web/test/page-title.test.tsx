import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { titleOf } from "../src/page-title.js";
import { navigate } from "../src/router.js";

/**
 * WCAG 2.4.2: the tab's title names the page shown, as its heading does, and carries no workspace
 * data (the browser keeps titles in its history). Two workspaces: the titles are the same in both.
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
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

/** The session answers; every other request stays unanswered, so each screen stays as it opens. */
function client(account: "a" | "b" | "signed-out") {
  return createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
      if (key === "GET /v1/session")
        return account === "signed-out"
          ? json(401, { code: "unauthorized" })
          : json(200, SESSIONS[account]);
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
}
const noHumanCheck = () => Promise.reject(new Error("not used"));

const PAGES: [string, string, string?][] = [
  ["/approvals", "Approvals"],
  ["/install", "Install in two minutes"],
  ["/start", "Get started"],
  ["/settings/api-keys", "API keys"],
  ["/settings/general", "General"],
  ["/budgets", "Budget"],
  ["/policies", "Policies", "Policy in force · Policies"],
  ["/policies/preview", "Policies", "Preview a draft policy · Policies"],
  ["/settings/approval-channels/email", "Confirm an address for alerts"],
  ["/reports", "Monthly report"],
  ["/wallets", "Wallet limits"],
  ["/settings/approval-channels", "Approval channels"],
  ["/actions/00000000-0000-4000-8000-000000000a01", "Action"],
  ["/actions/00000000-0000-4000-8000-000000000a01/receipt", "Receipt"],
  ["/no-such-page", "Page not found"],
];

const SETTINGS_SECTIONS = new Set([
  "/settings/api-keys",
  "/settings/general",
  "/settings/approval-channels",
]);

describe("the title of each page", () => {
  it.each(["a", "b"] as const)(
    "workspace %s: every page's title is its heading, then Levyrail",
    async (account) => {
      render(<App client={client(account)} humanCheck={noHumanCheck} />);
      await screen.findByRole("heading", { level: 1, name: "Approvals" });
      for (const [path, heading, title = heading] of PAGES) {
        act(() => {
          navigate(path);
        });
        const h1 = await screen.findByRole("heading", { level: 1, name: heading });
        await waitFor(() => {
          // A Settings hub section's tab also names the hub (C12 7996047988 S1).
          const hub = SETTINGS_SECTIONS.has(path) ? " · Settings" : "";
          expect(document.title).toBe(`${title}${hub} · Levyrail`);
        });
        expect(h1.textContent.trim()).toBe(heading);
        expect(document.title).not.toContain(SESSIONS[account].org.name);
      }
    },
  );

  it("signed out, the title says sign in, on any path", async () => {
    window.history.replaceState(null, "", "/settings/api-keys");
    render(<App client={client("signed-out")} humanCheck={noHumanCheck} />);
    await waitFor(() => {
      expect(document.title).toBe("Sign in · Levyrail");
    });
  });

  it("the client version keeps its own title, with no Levyrail in it", async () => {
    window.history.replaceState(null, "", "/report/client");
    render(<App client={client("a")} humanCheck={noHumanCheck} />);
    await waitFor(() => {
      expect(document.title).toMatch(/^Report \d{4}-\d{2}$/);
    });
    act(() => {
      navigate("/reports");
    });
    await waitFor(() => {
      expect(document.title).toBe("Monthly report · Levyrail");
    });
  });

  it("an action's page is named by its kind of page only, whatever its id", () => {
    expect(titleOf("/actions/cms.publish_post")).toBe("Action · Levyrail");
    expect(titleOf("/actions/x/receipt")).toBe("Receipt · Levyrail");
    expect(titleOf("/actions/x/receipt/more")).toBe("Page not found · Levyrail");
    expect(titleOf("/constructor")).toBe("Page not found · Levyrail");
  });
});
