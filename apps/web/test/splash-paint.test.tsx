// The opening splash ends once the first page has painted, between the end of the drawing (1.4 s)
// and 4 s; with reduced motion as soon as the page has painted (C12 7855572247, mobile load).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { DRAWN_MS, endSplashWhenPainted, resetSplashForTest } from "../src/splash.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(WEB, "src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const root = document.documentElement;

beforeEach(() => {
  window.history.replaceState(null, "", "/approvals"); // IA v2: `/` is the Overview
  resetSplashForTest();
  root.classList.remove("splash-end", "no-splash");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  root.classList.remove("splash-end", "no-splash");
});

/** Frames run only when the test says so. */
function frames() {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => queue.push(cb));
  return () => {
    for (const cb of queue.splice(0)) cb(0);
  };
}

describe("endSplashWhenPainted", () => {
  it("waits for the paint (two frames), then for the end of the drawing", () => {
    vi.useFakeTimers();
    const frame = frames();
    endSplashWhenPainted(() => 300, false);
    vi.advanceTimersByTime(5000);
    expect(root.classList.contains("splash-end")).toBe(false); // no frame yet: not painted
    frame();
    vi.advanceTimersByTime(5000);
    expect(root.classList.contains("splash-end")).toBe(false); // one frame: before the paint
    frame();
    vi.advanceTimersByTime(DRAWN_MS - 300 - 1);
    expect(root.classList.contains("splash-end")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(root.classList.contains("splash-end")).toBe(true);
  });

  it("a page painted after the drawing ends it at once", () => {
    vi.useFakeTimers();
    const frame = frames();
    endSplashWhenPainted(() => 2500, false);
    frame();
    frame();
    vi.advanceTimersByTime(0);
    expect(root.classList.contains("splash-end")).toBe(true);
  });

  it("with reduced motion there is no drawing to wait for", () => {
    vi.useFakeTimers();
    const frame = frames();
    endSplashWhenPainted(() => 100, true);
    frame();
    frame();
    vi.advanceTimersByTime(0);
    expect(root.classList.contains("splash-end")).toBe(true);
  });

  it("reads reduced motion from the splash's own CSS: rails that do not draw mean no wait", () => {
    vi.useFakeTimers();
    const frame = frames();
    const splash = document.createElement("div");
    splash.id = "splash";
    splash.innerHTML = '<svg><g class="rails"><path style="animation: none"></path></g></svg>';
    document.body.append(splash);
    try {
      endSplashWhenPainted(() => 100);
      frame();
      frame();
      vi.advanceTimersByTime(0);
      expect(root.classList.contains("splash-end")).toBe(true);
    } finally {
      splash.remove();
    }
  });

  it("rails that draw: it waits for the drawing", () => {
    vi.useFakeTimers();
    const frame = frames();
    const splash = document.createElement("div");
    splash.id = "splash";
    splash.innerHTML =
      '<svg><g class="rails"><path style="animation: rail-draw 0.8s ease-out 0.1s forwards"></path></g></svg>';
    document.body.append(splash);
    try {
      endSplashWhenPainted(() => 100);
      frame();
      frame();
      vi.advanceTimersByTime(DRAWN_MS - 101);
      expect(root.classList.contains("splash-end")).toBe(false);
      vi.advanceTimersByTime(1);
      expect(root.classList.contains("splash-end")).toBe(true);
    } finally {
      splash.remove();
    }
  });

  it("runs once per page load, and not at all when the splash is off", () => {
    vi.useFakeTimers();
    const frame = frames();
    root.classList.add("no-splash");
    endSplashWhenPainted(() => 5000, false);
    root.classList.remove("no-splash");
    endSplashWhenPainted(() => 5000, false);
    frame();
    frame();
    vi.advanceTimersByTime(0);
    expect(root.classList.contains("splash-end")).toBe(false);
  });
});

describe("the splash's CSS", () => {
  const rule = (selector: string, within = css) =>
    new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.#]/g, "\\$&")} \\{([^}]*)\\}`).exec(
      within,
    )?.[1] ?? "";

  it("is gone by 4 s on its own, and fades in 150 ms, opacity only, once the page is painted", () => {
    expect(rule("#splash")).toMatch(/animation: splash-out 0\.15s linear 3\.85s forwards;/);
    expect(rule("html.splash-end #splash")).toMatch(
      /animation: splash-end 0\.15s linear forwards;/,
    );
    // Its own keyframes, so the fade starts when asked rather than at the cap's start time.
    expect(css).toMatch(
      /@keyframes splash-end \{\s*to \{\s*opacity: 0;\s*visibility: hidden;\s*\}/,
    );
    // Nothing that moves the layout: the layer is fixed and only its opacity and visibility change.
    expect(rule("#splash")).toMatch(/position: fixed;/);
    expect(css).toMatch(
      /@keyframes splash-out \{\s*to \{\s*opacity: 0;\s*visibility: hidden;\s*\}/,
    );
  });

  it("with reduced motion: no fade, gone once painted, and by 4 s at most", () => {
    const reduced =
      /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(rule("#splash", reduced)).toMatch(/animation: splash-out 0s linear 4s forwards;/);
    expect(rule("html.splash-end #splash", reduced)).toMatch(
      /animation: splash-end 0s linear forwards;/,
    );
  });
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

/** The session answers when `answer` is called; every other request stays unanswered. */
function client(account: "a" | "b") {
  let answer!: () => void;
  const session = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const api = createApiClient(
    (url, init) => {
      const path = new URL(url instanceof Request ? url.url : url, "http://x").pathname;
      if (`${init?.method ?? "GET"} ${path}` === "GET /v1/session")
        return session.then(
          () =>
            new Response(JSON.stringify(SESSIONS[account]), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
      return new Promise<Response>(() => undefined);
    },
    () => "__Host-levyrail_csrf=csrf",
  );
  return { api, answer };
}

describe("in the app", () => {
  it.each(["a", "b"] as const)(
    "workspace %s: the splash stays while the session is asked, and ends once the first page is painted",
    async (account) => {
      const frame = frames();
      const { api, answer } = client(account);
      render(<App client={api} humanCheck={() => Promise.reject(new Error("not used"))} />);
      frame();
      frame();
      await new Promise((r) => setTimeout(r, 20));
      expect(root.classList.contains("splash-end")).toBe(false);
      answer();
      await screen.findByRole("heading", { level: 1, name: "Approvals" });
      // The effect that asks for the frames may run after the heading is found: run the frames
      // on every check, until the class is set (the drawing wait is at most 1.4 s after that).
      await waitFor(
        () => {
          frame();
          expect(root.classList.contains("splash-end")).toBe(true);
        },
        { timeout: DRAWN_MS + 2000 },
      );
    },
  );
});
