import { afterEach, describe, expect, it, vi } from "vitest";
import { DRAWN_MS, endSplashWhenPainted, resetSplashForTest } from "../src/splash.js";

/**
 * The splash ends once the first page has painted, after a short floor so it does not flash; it no
 * longer waits 1.4 s for the logo to finish drawing (C12's slowness item 1, ops #5 8101278864).
 */
const root = document.documentElement;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  root.classList.remove("splash-end");
  resetSplashForTest();
});

function frames(): () => void {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => queue.push(cb));
  return () => {
    for (const cb of queue.splice(0)) cb(0);
  };
}

describe("the splash floor", () => {
  it("is at most 300 ms", () => {
    expect(DRAWN_MS).toBeLessThanOrEqual(300);
  });

  it("a page painted at 220 ms ends the splash by 300 ms, not at 1.4 s", () => {
    vi.useFakeTimers();
    const frame = frames();
    endSplashWhenPainted(() => 220, false);
    frame();
    frame();
    vi.advanceTimersByTime(80);
    expect(root.classList.contains("splash-end")).toBe(true);
  });
});
