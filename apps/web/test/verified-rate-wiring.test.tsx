import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * The verified rate screen (ADR-016, api-spec §4.18) reads a `planned` route: it is mounted,
 * linked (Agents, after Wallets) and titled only when `VITE_VERIFIED_RATE` is "1", so the route is
 * never asked while the flag is off. Two workspaces: each sees only its own agents.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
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
const agent = (agent_id: string, agent_name: string, verified: number) => ({
  agent_id,
  agent_name,
  proposed: verified,
  denied_by_policy: 0,
  rejected: 0,
  invalidated: 0,
  lapsed: 0,
  pending: 0,
  execution_failed: 0,
  unknown: 0,
  verification_failed: 0,
  verified,
  not_checked: 0,
  sandbox: 0,
  finished: verified,
  verified_rate_bp: verified < 5 ? null : 10000,
});
const AGENTS = {
  a: [agent("01900000-0000-7000-8000-0000000000a1", "Agent of A", 6)],
  b: [agent("01900000-0000-7000-8000-0000000000b1", "Agent of B", 7)],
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
      const u = new URL(url instanceof Request ? url.url : url, "http://x");
      const key = `${init?.method ?? "GET"} ${u.pathname}`;
      asked.push(key);
      if (key === "GET /v1/session") return json(200, SESSIONS[account]);
      if (key === "GET /v1/agents/verified-rate")
        // The window answered is the window asked (§4.18).
        return json(200, {
          window: { since: u.searchParams.get("since"), until: u.searchParams.get("until") },
          agents: AGENTS[account],
        });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("verified rate screen behind VITE_VERIFIED_RATE", () => {
  it("flag off: no nav link, /verified-rate is not found, and the route is never asked", async () => {
    const asked = open("/verified-rate", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.queryByRole("link", { name: "Verified rate" })).toBeNull();
    expect(asked).not.toContain("GET /v1/agents/verified-rate");
    await waitFor(() => {
      expect(document.title).toBe("Page not found · Levyrail");
    });
  });

  it("flag on: a link in Agents after Wallets, the screen, its title and the workspace's agents", async () => {
    vi.stubEnv("VITE_VERIFIED_RATE", "1");
    const asked = open("/verified-rate", "a");
    await screen.findByRole("heading", { name: "Verified rate", level: 1 });
    const link = screen.getByRole("link", { name: "Verified rate" });
    expect(link.getAttribute("href")).toBe("/verified-rate");
    const group = link.closest("ul");
    if (group === null) throw new Error("the link is in no list");
    const names = within(group)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(names.indexOf("Verified rate")).toBe(names.indexOf("Wallets") + 1);
    await screen.findByText("6 of 6 finished actions verified · last 30 days");
    expect(asked).toContain("GET /v1/agents/verified-rate");
    await waitFor(() => {
      expect(document.title).toBe("Verified rate · Levyrail");
    });
  });

  it("flag on, a second workspace: only its own agents, nothing of the first", async () => {
    vi.stubEnv("VITE_VERIFIED_RATE", "1");
    open("/verified-rate", "a");
    await screen.findByText("Agent of A");
    cleanup();
    open("/verified-rate", "b");
    await screen.findByText("Agent of B");
    expect(document.body.textContent).not.toContain("Agent of A");
  });
});
