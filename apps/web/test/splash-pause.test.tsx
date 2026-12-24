// C12's finding S1 on IA v2 PR1d (#1867): the first load of a paused org must not move the page
// down when the banner arrives. The opening splash waits for the first kill switch read (at most
// PAUSE_HOLD_MS), so the banner is in the first paint. Two workspaces.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, PAUSE_HOLD_MS } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { resetSplashForTest } from "../src/splash.js";

const root = document.documentElement;
beforeEach(() => {
  window.history.replaceState(null, "", "/approvals");
  resetSplashForTest();
  root.classList.remove("splash-end", "no-splash");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  root.classList.remove("splash-end", "no-splash");
});

function frames() {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => queue.push(cb));
  return () => {
    for (const cb of queue.splice(0)) cb(0);
  };
}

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
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** The kill switch read answers "on" when `answer` is called; other reads (but the session) wait. */
function client(account: "a" | "b") {
  let answer!: () => void;
  const killSwitch = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const api = createApiClient(
    (url, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
      if (key === "GET /v1/session") return Promise.resolve(json(SESSIONS[account]));
      if (key === "GET /v1/kill-switch")
        return killSwitch.then(() =>
          json({
            org: { state: "on", since: "2026-12-23T09:00:00Z" },
            api_keys: [],
            global: { state: "off" },
          }),
        );
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  return { api, answer };
}

describe.each(["a", "b"] as const)("workspace %s, paused", (account) => {
  it("the splash stays until the kill switch is read, and the banner is there when it ends", async () => {
    const frame = frames();
    const { api, answer } = client(account);
    render(<App client={api} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    for (let i = 0; i < 5; i++) {
      frame();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(root.classList.contains("splash-end")).toBe(false);
    // The page is laid out but held hidden, so the banner's arrival moves nothing seen.
    expect(document.getElementById("main")?.hasAttribute("data-holding")).toBe(true);
    answer();
    await waitFor(
      () => {
        frame();
        expect(root.classList.contains("splash-end")).toBe(true);
      },
      { timeout: 3000 },
    );
    expect(document.body.textContent).toMatch(/All agents are paused/);
    expect(document.getElementById("main")?.hasAttribute("data-holding")).toBe(false);
  });

  it("a read that does not answer holds the splash no longer than the cap", async () => {
    const frame = frames();
    const { api } = client(account);
    const started = performance.now();
    render(<App client={api} humanCheck={() => Promise.reject(new Error("not used"))} />);
    await screen.findByRole("heading", { level: 1, name: "Approvals" });
    await waitFor(
      () => {
        frame();
        expect(root.classList.contains("splash-end")).toBe(true);
      },
      { timeout: PAUSE_HOLD_MS + 2000 },
    );
    expect(performance.now() - started).toBeGreaterThanOrEqual(PAUSE_HOLD_MS - 50);
  });
});
