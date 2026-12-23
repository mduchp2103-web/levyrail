import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * The Members screen (ADR-017, api-spec §6.3b) reads a `planned` route: it is mounted, linked and
 * titled only when `VITE_MEMBERS` is "1", so the route is never asked while the flag is off. Two
 * workspaces: each lists only its own members.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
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
const MEMBERS = {
  a: [{ user_id: SESSIONS.a.user.id, display_name: "Ann", role: "owner", you: true }],
  b: [{ user_id: SESSIONS.b.user.id, display_name: "Bo", role: "viewer", you: true }],
};
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

function open(path: string, account: "a" | "b") {
  window.history.replaceState(null, "", path);
  const asked: string[] = [];
  const client = createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
      asked.push(key);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/members") return json(200, { members: MEMBERS[account] });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("Members screen behind VITE_MEMBERS", () => {
  it("flag off: no nav link, /members is not found, and the members route is never asked", async () => {
    const asked = open("/settings/members", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.queryByRole("link", { name: "Members" })).toBeNull();
    expect(asked).not.toContain("GET /v1/members");
    await waitFor(() => {
      expect(document.title).toBe("Page not found · Levyrail");
    });
  });

  it("flag on: a nav link, the screen, its title, and the workspace's own members", async () => {
    vi.stubEnv("VITE_MEMBERS", "1");
    const asked = open("/settings/members", "a");
    await screen.findByRole("heading", { name: "Members", level: 1 });
    expect(
      within(screen.getByRole("navigation", { name: "Sections" }))
        .getByRole("link", { name: "Members" })
        .getAttribute("href"),
    ).toBe("/settings/members");
    await screen.findByText(/Ann/);
    expect(asked).toContain("GET /v1/members");
    await waitFor(() => {
      expect(document.title).toBe("Members · Settings · Levyrail");
    });
  });

  it("flag on, a second workspace: only its own members, nothing of the first", async () => {
    vi.stubEnv("VITE_MEMBERS", "1");
    open("/settings/members", "a");
    await screen.findByText(/Ann/);
    cleanup();
    open("/settings/members", "b");
    await screen.findByText(/Bo/);
    expect(document.body.textContent).not.toContain("Ann");
  });
});
