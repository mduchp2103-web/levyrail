import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * C5 walk 9, W9-5: the menu item that opens the verified rate screen bears the screen's own name,
 * "Verified rate", as its h1 does (C9 8031723750); the group stays "Agents". Two workspaces.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/approvals");
});

const session = (k: "a" | "b") => ({
  user: {
    id: `00000000-0000-4000-8000-0000000000${k}${k}`,
    display_name: k,
    email: `${k}@x.example`,
  },
  org: { id: `00000000-0000-4000-8000-0000000000${k}1`, name: `Workspace ${k}` },
  expires_at: "2030-01-01T00:00:00Z",
});

describe("the menu names the screen as its title does", () => {
  it.each(["a", "b"] as const)("workspace %s", async (k) => {
    vi.stubEnv("VITE_VERIFIED_RATE", "1");
    window.history.replaceState(null, "", "/agents");
    const client = createApiClient(
      (url, init) => {
        const u = new URL(url instanceof Request ? url.url : url, "http://x");
        if (`${init?.method ?? "GET"} ${u.pathname}` === "GET /v1/session")
          return Promise.resolve(
            new Response(JSON.stringify(session(k)), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        return new Promise<Response>(() => undefined);
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByRole("heading", { level: 1, name: "Verified rate" });
    const link = screen.getByRole("link", { name: "Verified rate" });
    expect(link.getAttribute("href")).toBe("/agents");
    const nav = link.closest("nav");
    if (nav === null) throw new Error("the link is in no nav");
    expect(within(nav).queryByRole("link", { name: "Agents" })).toBeNull();
  });
});
