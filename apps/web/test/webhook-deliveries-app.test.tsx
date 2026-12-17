import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";

/**
 * Outbound webhooks, the deliveries mounted in the app (ADR-028 AC-U4). Behind `VITE_WEBHOOKS`:
 * flag on, the deliveries are asked only once the endpoints are read; flag off, never. Two
 * workspaces on two sites: each asks with its own session only.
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
    org: { id: "00000000-0000-4000-8000-00000000a0a0", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: "Bo", email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-00000000b0b0", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;
const ENDPOINTS = {
  a: "https://hooks.blog-a.example/levyrail",
  b: "https://hooks.shop-b.example/in",
} as const;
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
      if (key === "GET /v1/webhooks/endpoints")
        return json(200, {
          endpoints: [
            {
              id:
                account === "a"
                  ? "00000000-0000-4000-8000-0000000000a1"
                  : "00000000-0000-4000-8000-0000000000b1",
              url: ENDPOINTS[account],
              event_types: ["action.execution"],
              active: true,
              disabled_reason: null,
              created_at: "2026-12-17T08:00:00.000Z",
            },
          ],
        });
      if (key === "GET /v1/webhooks/deliveries")
        return json(200, { deliveries: [], next_cursor: null });
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
  return asked;
}

describe("Webhook deliveries in the app behind VITE_WEBHOOKS", () => {
  it.each(["a", "b"] as const)(
    "flag on, workspace %s: the deliveries are asked once the endpoints are read",
    async (account) => {
      vi.stubEnv("VITE_WEBHOOKS", "1");
      const asked = open("/settings/webhooks", account);
      await screen.findByRole("heading", { name: "Deliveries", level: 2 });
      await waitFor(() => {
        expect(asked).toContain("GET /v1/webhooks/deliveries");
      });
      expect(asked.indexOf("GET /v1/webhooks/endpoints")).toBeLessThan(
        asked.indexOf("GET /v1/webhooks/deliveries"),
      );
    },
  );

  it("flag off: the page is not found and the deliveries are never asked", async () => {
    const asked = open("/settings/webhooks", "a");
    await screen.findByRole("heading", { name: "Page not found" });
    expect(asked).not.toContain("GET /v1/webhooks/deliveries");
    expect(screen.queryByRole("heading", { name: "Deliveries" })).toBeNull();
  });
});
