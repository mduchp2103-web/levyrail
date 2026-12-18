import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * The Overview page (redesign spec v1) is mounted, linked (first under Overview) and titled only
 * when `VITE_OVERVIEW` is "1"; with the flag off nothing changes. Two workspaces on two sites: each
 * sees only its own actions.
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
const action = (id: string, site: string, type: string) => ({
  action_id: id,
  type,
  site_id: site,
  status: { authorization: "PENDING", execution: "NOT_STARTED", verification: "NOT_CHECKED" },
});
const ACTIONS = {
  a: [action("01900000-0000-7000-8000-0000000000a1", "site-a", "wordpress.update_post")],
  b: [action("01900000-0000-7000-8000-0000000000b1", "site-b", "wordpress.create_draft")],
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
      if (key === "GET /v1/actions")
        return json(200, { data: ACTIONS[account], next_cursor: null });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("Overview behind VITE_OVERVIEW", () => {
  it("flag off: no nav link, /overview is not found, and its reads are never made", async () => {
    const asked = open("/overview", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(screen.queryByRole("link", { name: "Overview" })).toBeNull();
    expect(asked).not.toContain("GET /v1/actions");
    await waitFor(() => {
      expect(document.title).toBe("Page not found · Levyrail");
    });
  });

  it("flag on: the first link of its group, the page, its title and the workspace's actions", async () => {
    vi.stubEnv("VITE_OVERVIEW", "1");
    open("/overview", "a");
    await screen.findByRole("heading", { name: "Overview", level: 1 });
    const link = screen.getByRole("link", { name: "Overview" });
    expect(link.getAttribute("href")).toBe("/overview");
    const group = link.closest("ul");
    if (group === null) throw new Error("the link is in no list");
    expect(within(group).getAllByRole("link")[0]).toBe(link);
    const waiting = await screen.findByRole("region", { name: "Waiting for approval" });
    await within(waiting).findByRole("link", { name: "wordpress.update_post" });
    await waitFor(() => {
      expect(document.title).toBe("Overview · Levyrail");
    });
  });

  it("flag on, a second workspace: only its own actions, nothing of the first", async () => {
    vi.stubEnv("VITE_OVERVIEW", "1");
    open("/overview", "a");
    await screen.findAllByRole("link", { name: "wordpress.update_post" });
    cleanup();
    open("/overview", "b");
    await screen.findAllByRole("link", { name: "wordpress.create_draft" });
    expect(screen.queryByRole("link", { name: "wordpress.update_post" })).toBeNull();
  });
});
